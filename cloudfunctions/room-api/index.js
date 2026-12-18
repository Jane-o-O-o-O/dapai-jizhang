const cloud = require('wx-server-sdk')
const crypto = require('crypto')
const { computeSettlement } = require('./settlement')

cloud.init({
  env: cloud.DYNAMIC_CURRENT_ENV
})

const db = cloud.database({ throwOnNotFound: false })
const rooms = db.collection('poker_rooms')
let collectionsReady = false

function now() {
  return Date.now()
}

function genId() {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36)
}

function error(code, extra) {
  return Object.assign({ ok: false, error: code }, extra || {})
}

function success(data) {
  return Object.assign({ ok: true }, data || {})
}

function isCollectionExistsError(err) {
  const message = String((err && (err.errMsg || err.message)) || '')
  const lower = message.toLowerCase()
  return lower.indexOf('exist') >= 0 || lower.indexOf('already') >= 0 || message.indexOf('已存在') >= 0
}

async function ensureCollection(name) {
  try {
    await db.createCollection(name)
  } catch (err) {
    if (isCollectionExistsError(err)) return
    throw err
  }
}

async function ensureCollections() {
  if (collectionsReady) return
  await Promise.all(['poker_rooms', 'poker_histories', 'poker_users', 'poker_room_codes'].map(ensureCollection))
  collectionsReady = true
}

function normalizeRoom(doc) {
  if (!doc) return null
  const room = Object.assign({}, doc)
  const id = room.id || room._id
  delete room._id
  delete room._openid
  if (id) room.id = id
  // 旧版建房时首座固定为房主。缺少微信身份时不能把权限顺延给后来者。
  const first = room.players && room.players[0]
  if (!room.ownerId && first && first.openid && first.role !== 'tea') room.ownerId = first.id
  return room
}

function summarizeRoom(room) {
  return {
    id: room.id,
    name: room.name,
    players: room.players || [],
    revision: room.revision || 0,
    createRequestId: room.createRequestId || '',
    status: room.status,
    createdAt: room.createdAt,
    updatedAt: room.updatedAt,
    finishedAt: room.finishedAt || 0
  }
}

function isSharedAvatar(url) {
  return /^(cloud|https):\/\//i.test(url || '') && !/^https:\/\/(tmp|usr|localhost|127\.0\.0\.1)([:/]|$)/i.test(url)
}

function isProfileReady(profile) {
  return !!(profile && profile.nickname)
}

async function getProfileByOpenid(openid, database = db) {
  const { data } = await database.collection('poker_users').doc(openid).get()
  if (!data) return null
  return {
    openid,
    nickname: typeof data.nickname === 'string' ? data.nickname.trim() : '',
    avatarUrl: isSharedAvatar(data.avatarUrl) ? data.avatarUrl : '',
    syncPending: !!data.syncPending,
    createdAt: data.createdAt,
    updatedAt: data.updatedAt
  }
}

// 旧版客户端随建房、入房请求提交昵称。仅在缺少云端资料时使用，身份始终取自微信。
async function getRoomProfile(transaction, openid, legacyPlayer) {
  const profile = await getProfileByOpenid(openid, transaction)
  if (isProfileReady(profile) || !legacyPlayer || typeof legacyPlayer.name !== 'string') return profile
  const nickname = legacyPlayer.name.trim()
  if (!nickname) return profile
  const timestamp = now()
  const saved = {
    openid, nickname,
    avatarUrl: isSharedAvatar(legacyPlayer.avatarUrl) ? legacyPlayer.avatarUrl : '',
    createdAt: (profile && profile.createdAt) || timestamp,
    updatedAt: timestamp
  }
  await transaction.collection('poker_users').doc(openid).set({ data: saved })
  return saved
}

function validRequestId(value) {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(value)
}

function createRoomName() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  let name = ''
  for (let i = 0; i < 5; i++) name += chars[crypto.randomInt(chars.length)]
  return name
}

async function getRoomById(roomId, database = db) {
  const id = String(roomId || '').trim()
  if (!id) return null
  const { data } = await database.collection('poker_rooms').doc(id).get()
  return normalizeRoom(data)
}

// 旧房间可能给同一微信账号建过多个座位。保留首次入座的位置和 ID，合并每一笔分数。
function mergeDuplicateSeats(room) {
  const seats = new Map()
  const players = []
  for (const player of room.players) {
    const first = player.openid && seats.get(player.openid)
    if (!first) {
      players.push(player)
      if (player.openid) seats.set(player.openid, player)
      continue
    }

    first.score = addScores(first.score, player.score)
    for (const round of room.rounds) {
      const scores = round.scores
      if (scores[player.id] === undefined) continue
      scores[first.id] = addScores(scores[first.id] || 0, scores[player.id])
      delete scores[player.id]
    }
  }
  if (players.length === room.players.length) return false
  room.players = players
  return true
}

// 所有写入都基于事务中读取的房间。发生冲突时由云数据库重新执行本次变更。
async function updateRoom(roomId, change) {
  return db.runTransaction(async transaction => {
    const room = await getRoomById(roomId, transaction)
    if (!room) return error('room_not_found')
    if (room.status !== 'playing') return error(room.status === 'closed' ? 'room_closed' : 'room_finished')

    const merged = mergeDuplicateSeats(room)
    const result = await change(room, transaction)
    if (!result.ok) return result
    if (merged || result.changed !== false) {
      room.revision = (room.revision || 0) + 1
      room.updatedAt = Math.max(now(), (room.updatedAt || 0) + 1)
      await transaction.collection('poker_rooms').doc(room.id).set({ data: room })
      if (room.status === 'finished') {
        result.game = buildGame(room)
        await transaction.collection('poker_histories').doc(room.id).set({ data: result.game })
      }
    }
    delete result.changed
    return result
  }, 6)
}

function syncPlayer(room, profile) {
  let player = room.players.find(item => item.openid === profile.openid)
  if (!player) {
    player = { id: genId(), openid: profile.openid, score: 0 }
    const tea = room.players.findIndex(item => !item.openid && item.name === '茶水')
    room.players.splice(tea < 0 ? room.players.length : tea, 0, player)
  }
  const changed = player.name !== profile.nickname || player.avatarUrl !== profile.avatarUrl
  player.name = profile.nickname
  player.avatarUrl = profile.avatarUrl
  return success({ room, player, profile, changed })
}

// 房间仍按积分存储，按百分之一积分做整数加减和结算。
function scoreUnits(value) {
  return Math.round(value * 100)
}

function addScores(left, right) {
  return (scoreUnits(left) + scoreUnits(right)) / 100
}

function hasMembers(room) {
  return new Set(room.players.map(p => p.openid).filter(Boolean)).size >= 2
}

function hasScores(room) {
  return room.rounds.some(round => Object.values(round.scores || {}).some(value => value !== 0))
}

function isMember(room, openid) {
  return room.players.some(p => p.openid === openid)
}

function isOwner(room, openid) {
  return !!room.ownerId && room.players.some(p => p.id === room.ownerId && p.openid === openid)
}

async function ping() {
  return success({
    service: 'room-api',
    time: now()
  })
}

async function createRoom(payload, openid) {
  const legacyClient = payload.requestId === undefined
  const requestId = legacyClient ? genId() : payload.requestId
  if (!validRequestId(requestId)) return error('request_invalid')

  // 重试始终命中本人同一房间，ID 加 r= 后仍在微信小程序码 32 字符限制内。
  const id = crypto.createHash('sha256').update(openid + ':' + requestId).digest('hex').slice(0, 28)
  for (let attempt = 0; attempt < 8; attempt++) {
    const name = createRoomName()
    // 老房间没有占号记录，先避开。新房间的占号与建房在同一事务中完成。
    const legacy = await rooms.where({ name }).limit(1).get()
    if (legacy.data.length && legacy.data[0].id !== id) continue
    const result = await db.runTransaction(async transaction => {
      const codes = transaction.collection('poker_room_codes')
      // 旧版没有建房请求号，重复点击时复用本人上一间尚无人加入的空房。
      let lastRoom
      if (legacyClient) {
        const ownerKey = crypto.createHash('sha256').update(openid).digest('hex').slice(0, 24)
        lastRoom = codes.doc('owner_' + ownerKey)
        const { data } = await lastRoom.get()
        const previous = data && await getRoomById(data.roomId, transaction)
        if (previous && previous.status === 'playing' && isOwner(previous, openid) &&
            !hasMembers(previous) && !hasScores(previous)) {
          return success({ room: previous })
        }
      }
      const existing = await getRoomById(id, transaction)
      if (existing) {
        if (existing.createRequestId !== requestId || !isOwner(existing, openid)) return error('request_invalid')
        if (existing.status !== 'playing') return error(existing.status === 'closed' ? 'room_closed' : 'room_finished')
        return success({ room: existing })
      }
      const reservation = codes.doc(name)
      if ((await reservation.get()).data) return error('room_code_conflict')
      const profile = await getRoomProfile(transaction, openid, payload.owner)
      if (!isProfileReady(profile)) return error('profile_required', { profile })

      const timestamp = now()
      const room = {
        id, name, revision: 1, createRequestId: requestId,
        players: [{ id: genId(), name: '茶水', role: 'tea', avatarUrl: '', score: 0, openid: '' }],
        rounds: [],
        status: 'playing',
        createdAt: timestamp,
        updatedAt: timestamp,
        finishedAt: 0
      }
      room.ownerId = syncPlayer(room, profile).player.id
      await reservation.set({ data: { roomId: id } })
      if (lastRoom) await lastRoom.set({ data: { roomId: id } })
      await transaction.collection('poker_rooms').doc(id).set({ data: room })
      return success({ room, profile })
    }, 6)
    if (result.error !== 'room_code_conflict') return result
  }
  return error('room_code_conflict')
}

async function getMyProfile(payload, openid) {
  const profile = await getProfileByOpenid(openid)
  if (profile && profile.syncPending) await syncSavedProfile(profile)
  return success({ profile })
}

async function syncActiveRooms(openid) {
  let lastId = ''
  while (true) {
    const filter = { status: 'playing', 'players.openid': openid }
    if (lastId) filter._id = db.command.gt(lastId)
    const { data } = await rooms.where(filter).field({ _id: true }).orderBy('_id', 'asc').limit(10).get()
    await Promise.all(data.map(doc => updateRoom(doc._id, async (room, transaction) => {
      if (!room.players.some(player => player.openid === openid)) return error('player_not_found')
      const profile = await getProfileByOpenid(openid, transaction)
      if (!isProfileReady(profile)) return error('profile_required')
      return syncPlayer(room, profile)
    })))
    if (data.length < 10) return
    lastId = data[data.length - 1]._id
  }
}

// 先持久保存资料。同步中断的标记会随下次获取资料自动补偿。
async function syncSavedProfile(profile) {
  try {
    await syncActiveRooms(profile.openid)
    await db.runTransaction(async transaction => {
      const current = await getProfileByOpenid(profile.openid, transaction)
      if (!current || !current.syncPending || current.updatedAt !== profile.updatedAt) return
      current.syncPending = false
      await transaction.collection('poker_users').doc(profile.openid).set({ data: current })
    })
    profile.syncPending = false
  } catch (err) {
    console.error('profile sync pending', err.message)
  }
}

async function saveMyProfile(payload, openid) {
  const nickname = typeof payload.nickname === 'string' ? payload.nickname.trim() : ''
  const avatarUrl = String(payload.avatarUrl || '').trim()
  if (!nickname) return error('player_name_required')
  if (avatarUrl && !isSharedAvatar(avatarUrl)) return error('player_avatar_invalid')

  const profile = await db.runTransaction(async transaction => {
    const current = await getProfileByOpenid(openid, transaction)
    const timestamp = Math.max(now(), ((current && current.updatedAt) || 0) + 1)
    const saved = {
      openid, nickname, syncPending: true,
      avatarUrl: payload.avatarUrl === undefined && current ? current.avatarUrl : avatarUrl,
      createdAt: (current && current.createdAt) || timestamp,
      updatedAt: timestamp
    }
    await transaction.collection('poker_users').doc(openid).set({ data: saved })
    return saved
  })
  await syncSavedProfile(profile)
  return success({ profile, syncPending: profile.syncPending })
}

async function getRoom(payload, openid) {
  const room = await getRoomById(payload.roomId)
  if (!room || !isMember(room, openid)) return error('room_not_found')
  return success({ room })
}

async function getRoomByCode(payload, openid) {
  const code = String(payload.code || '').trim().toUpperCase()
  if (!code) return error('room_code_required')

  const result = await rooms.where({ name: code }).limit(2).get()
  if (result.data.length > 1) return error('room_code_conflict')
  const room = normalizeRoom(result.data[0])
  if (!room) return error('room_not_found')
  if (isMember(room, openid)) return success({ room })
  return success({ room: { id: room.id, name: room.name } })
}

async function listRooms(payload, openid) {
  const filter = { 'players.openid': openid }
  if (payload.status) filter.status = String(payload.status).trim()
  const result = await rooms.where(filter).orderBy('updatedAt', 'desc').limit(50).get()
  return success({ rooms: result.data.map(normalizeRoom).map(summarizeRoom) })
}

async function addPlayer(payload, openid) {
  return updateRoom(payload.roomId, async (room, transaction) => {
    const profile = await getRoomProfile(transaction, openid, payload.player)
    if (!isProfileReady(profile)) return error('profile_required', { profile })
    return syncPlayer(room, profile)
  })
}

async function addRound(payload, openid) {
  return updateRoom(payload.roomId, room => {
    const sourceId = String(payload.sourceId || '').trim()
    const targetId = String(payload.targetId || '').trim()
    if (!sourceId || !targetId) return error('source_and_target_required')
    if (!['string', 'number'].includes(typeof payload.amount) || !/^(?:\d{1,6}(?:\.\d{1,2})?|\.\d{1,2})$/.test(payload.amount)) {
      return error('amount_invalid')
    }
    const amount = Number(payload.amount)
    if (!amount) return error('amount_invalid')

    const source = (room.players || []).find(player => player.id === sourceId)
    const target = (room.players || []).find(player => player.id === targetId)
    if (!source || !target) return error('player_not_found')

    if (source.openid !== openid || source.id === target.id) return error('invalid_source')
    // 会删除小数点的旧版没有请求号，无法从 125 还原用户输入的 1.25。
    const requestId = payload.requestId
    if (requestId === undefined) return error('client_outdated')
    if (!validRequestId(requestId)) return error('request_invalid')
    const requestKey = sourceId + ':' + requestId
    if ((room.revokedRequests || []).includes(requestKey)) return error('round_not_found')
    const existing = room.rounds.find(item => item.requestKey === requestKey)
    if (existing) {
      if (existing.scores[targetId] !== amount) return error('request_invalid')
      return success({ room, round: existing, changed: false })
    }
    const scores = {}
    scores[sourceId] = -amount
    scores[targetId] = amount

    const round = {
      id: genId(),
      scores,
      requestKey,
      note: source.name + ' -> ' + target.name,
      amount,
      createdAt: now()
    }

    room.rounds.push(round)
    source.score = addScores(source.score, -amount)
    target.score = addScores(target.score, amount)
    return success({ room, round })
  })
}

async function deleteRound(payload, openid) {
  return updateRoom(payload.roomId, room => {
    if (!room.players.some(player => player.openid === openid)) return error('player_not_found')
    const roundId = String(payload.roundId || '').trim()
    const round = (room.rounds || []).find(item => item.id === roundId)
    if (!round) return error('round_not_found')

    if (round.requestKey) {
      room.revokedRequests = room.revokedRequests || []
      room.revokedRequests.push(round.requestKey)
    }
    for (const player of room.players || []) {
      const delta = round.scores[player.id]
      if (delta !== undefined) player.score = addScores(player.score, -delta)
    }

    room.rounds = (room.rounds || []).filter(item => item.id !== roundId)
    return success({ room })
  })
}

async function getSettlement(payload, openid) {
  const room = await getRoomById(payload.roomId)
  if (!room || !isMember(room, openid)) return error('room_not_found')
  if (room.status !== 'playing') return error(room.status === 'closed' ? 'room_closed' : 'room_finished')
  mergeDuplicateSeats(room)
  const empty = !hasScores(room)
  if (!empty && !hasMembers(room)) return error('room_empty')
  return success({ settlementList: computeSettlement(room.players), empty, revision: room.revision || 0 })
}

async function finishRoom(payload, openid) {
  if (!Number.isSafeInteger(payload.revision)) return error('client_outdated')
  return updateRoom(payload.roomId, room => {
    if (!isMember(room, openid)) return error('player_not_found')
    if (payload.revision !== (room.revision || 0)) return error('room_changed')
    const empty = !hasScores(room)
    if (!empty && !hasMembers(room)) return error('room_empty')
    if (room.players.reduce((sum, player) => sum + scoreUnits(player.score), 0) !== 0) return error('room_unbalanced')
    room.status = empty ? 'closed' : 'finished'
    room.finishedAt = now()
    return success({ room })
  })
}

function buildGame(room) {
  return {
    id: room.id,
    typeName: room.name || '房间',
    players: (room.players || []).map(player => ({ id: player.id, name: player.name, openid: player.openid || '' })),
    rounds: room.rounds || [],
    baseScore: 1,
    location: '',
    note: '',
    status: 'finished',
    createdAt: room.createdAt,
    updatedAt: room.updatedAt,
    finishedAt: room.finishedAt
  }
}

async function getRoomQRCode(payload, openid) {
  const room = await getRoomById(payload.roomId)
  if (!room || !isMember(room, openid)) return error('room_not_found')

  let fileID = room.qrFileID || ''
  if (!fileID) {
    const scene = 'r=' + room.id
    const cloudPath = 'room-qrcodes/' + room.id + '.png'
    const codeResult = await cloud.openapi.wxacode.getUnlimited({
      scene,
      page: 'pages/room/room',
      checkPath: false,
      envVersion: 'release',
      width: 430
    })

    const uploadResult = await cloud.uploadFile({
      cloudPath,
      fileContent: codeResult.buffer
    })
    fileID = uploadResult.fileID || ''
    room.qrFileID = fileID
    await rooms.doc(room.id).update({
      data: { qrFileID: fileID }
    })
  }

  const tempUrlResult = await cloud.getTempFileURL({
    fileList: [fileID]
  })
  const fileInfo = (tempUrlResult.fileList || [])[0] || {}

  return success({
    fileID,
    tempFileURL: fileInfo.tempFileURL || ''
  })
}

const handlers = {
  ping,
  getMyProfile,
  saveMyProfile,
  createRoom,
  getRoom,
  getRoomByCode,
  listRooms,
  addPlayer,
  addRound,
  deleteRound,
  getSettlement,
  finishRoom,
  getRoomQRCode
}

exports.main = async function (event) {
  try {
    const action = String(event.action || '').trim()
    if (!Object.prototype.hasOwnProperty.call(handlers, action)) return error('action_not_found')
    const handler = handlers[action]
    if (action === 'ping') return ping()
    const openid = cloud.getWXContext().OPENID
    if (!openid) return error('openid_required')
    await ensureCollections()
    return await handler(event.payload || {}, openid)
  } catch (err) {
    if (err.message === 'room_unbalanced') return error('room_unbalanced')
    console.error(err)
    return error('internal_error', {
      message: err.message || String(err)
    })
  }
}
