const FUNCTION_NAME = 'room-api'
const { genId } = require('./storage')
const pendingRoomRequests = new Map()
let currentOpenid = ''
let uploadedAvatar = null
let createdRoom = null

function normalizeError(err) {
  var raw = err || {}
  var detail = raw.result || raw.response || raw
  var code = raw.message || 'request_failed'
  var message = code

  if (detail && detail.error) {
    code = detail.error
    message = detail.error
  }
  if (detail && detail.errMsg) message = detail.errMsg
  if (detail && detail.message) message = detail.message

  var error = new Error(message)
  error.code = code
  error.response = detail
  return error
}

function getErrorMessage(err, fallback) {
  var code = (err && (err.code || err.message)) || ''
  var detailMessage = ''
  if (err && err.response) {
    detailMessage = err.response.message || err.response.errMsg || ''
  }
  var lowerDetail = detailMessage.toLowerCase()
  var lowerCode = String(code || '').toLowerCase()
  var messages = {
    cloud_function_unavailable: '云开发不可用',
    room_not_found: '房间不存在',
    room_finished: '房间已结束',
    room_closed: '房间已关闭',
    client_outdated: '请更新小程序后重试',
    owner_required: '仅房主可操作',
    room_code_conflict: '房间码重复，请通过分享进入',
    room_unbalanced: '积分不平衡，请核对记录',
    room_changed: '房间已更新，请重新结算',
    request_invalid: '本次记分已变更，请重新输入',
    invalid_source: '只能从自己的座位转给其他玩家',
    avatar_upload_failed: '头像上传失败，请重新选择',
    save_unconfirmed: '暂时无法确认保存结果，请重试',
    create_unconfirmed: '暂时无法确认建房结果，请重试',
    room_qr_failed: '小程序码加载失败，请再次点击创建房间',
    room_code_required: '请输入房间码',
    owner_name_required: '请先设置昵称',
    player_name_required: '请输入昵称',
    source_and_target_required: '请选择玩家',
    amount_invalid: '积分须大于0，最多6位整数、2位小数',
    player_not_found: '玩家不存在',
    round_not_found: '记录不存在',
    player_avatar_invalid: '头像不可用，请重新选择或移除',
    profile_required: '请先设置昵称',
    openid_required: '登录状态异常',
    action_not_found: '接口不存在',
    internal_error: '云服务异常'
  }

  if (lowerDetail.indexOf('collection') >= 0 || lowerDetail.indexOf('database') >= 0 || lowerDetail.indexOf('coll not exists') >= 0) return '云数据库未初始化'
  if (lowerDetail.indexOf('permission') >= 0 || lowerDetail.indexOf('access') >= 0 || lowerDetail.indexOf('auth') >= 0) return '云数据库无权限'
  if (messages[code]) return messages[code]
  if (lowerCode.indexOf('collection') >= 0 || lowerCode.indexOf('database') >= 0 || lowerCode.indexOf('coll not exists') >= 0) return '云数据库未初始化'
  if (lowerCode.indexOf('permission') >= 0 || lowerCode.indexOf('access') >= 0 || lowerCode.indexOf('auth') >= 0) return '云数据库无权限'
  if (lowerCode.indexOf('functionname') >= 0 || lowerCode.indexOf('function') >= 0) return '云函数未部署'
  return fallback || '操作失败'
}

function getErrorDetail(err) {
  if (!err) return '没有收到错误详情'
  var response = err.response || {}
  var detail = response.message || response.errMsg || err.message || err.code || ''
  if (!detail) return '没有收到错误详情'
  return String(detail).slice(0, 500)
}

function request(action, data) {
  return new Promise(function (resolve, reject) {
    if (!wx.cloud || !wx.cloud.callFunction) {
      reject(new Error('cloud_function_unavailable'))
      return
    }

    wx.cloud.callFunction({
      name: FUNCTION_NAME,
      data: {
        action: action,
        payload: data || {}
      },
      success: function (res) {
        var result = res.result || {}
        if (result.ok !== true) {
          reject(normalizeError(result))
          return
        }
        resolve(result)
      },
      fail: function (err) {
        const error = normalizeError(err)
        error.transportFailed = true
        reject(error)
      }
    })
  })
}

// 先保存建房请求号，回包丢失时，首页和历史页重试同一笔操作。
function pendingRoomRequest(openid) {
  if (!pendingRoomRequests.has(openid)) {
    let saved
    try {
      saved = wx.getStorageSync('poker_create_' + openid)
    } catch (err) {
      console.error('read pending room failed', err)
    }
    pendingRoomRequests.set(openid, typeof saved === 'string' && /^[\w-]{1,64}$/.test(saved) ? saved : '')
  }
  return pendingRoomRequests.get(openid)
}

function setRoomRequest(openid, requestId) {
  pendingRoomRequests.set(openid, requestId)
  const key = 'poker_create_' + openid
  try {
    if (requestId) wx.setStorageSync(key, requestId)
    else wx.removeStorageSync(key)
  } catch (err) {
    console.error('persist pending room failed', err)
  }
}

async function createRoom(owner) {
  if (!currentOpenid) await getMyProfile()
  const openid = currentOpenid
  if (!openid) throw normalizeError({ error: 'profile_required' })
  const requestId = pendingRoomRequest(openid) || genId()
  setRoomRequest(openid, requestId)
  try {
    const data = await request('createRoom', { owner: owner || {}, requestId })
    if (!data.room || !data.room.id) throw new Error('create_unconfirmed')
    if (data.room.status === 'closed') throw normalizeError({ error: 'room_closed' })
    if (data.room.status === 'finished') throw normalizeError({ error: 'room_finished' })

    // 小程序码就绪后才完成建房。失败时保留请求号，重试仍使用同一间房。
    const qrImageUrl = await downloadRoomCode(data.room.id)
    const player = data.room.players.find(item => item.openid === openid)
    createdRoom = { room: data.room, profile: data.profile, player, qrImageUrl }
    if (pendingRoomRequest(openid) === requestId) setRoomRequest(openid, '')
    return data.room
  } catch (err) {
    if (err.transportFailed) throw new Error('create_unconfirmed')
    if (['room_finished', 'room_closed', 'request_invalid'].includes(err.code) && pendingRoomRequest(openid) === requestId) {
      setRoomRequest(openid, '')
    }
    throw err
  }
}

function takeCreatedRoom(roomId) {
  if (!createdRoom || createdRoom.room.id !== roomId) return null
  const result = createdRoom
  createdRoom = null
  return result.player && result.player.openid === currentOpenid ? result : null
}

function ping() {
  return request('ping', {})
}

function getMyProfile() {
  return request('getMyProfile', {}).then(function (data) {
    currentOpenid = data.profile && data.profile.openid || ''
    return data.profile || null
  })
}

async function saveMyProfile(profile) {
  const nickname = typeof profile.nickname === 'string' ? profile.nickname.trim() : ''
  if (!nickname) throw new Error('player_name_required')
  let avatarUrl = (profile.avatarUrl || '').trim()

  // chooseAvatar 返回的临时路径仅本机可读，云端资料只保存可跨设备使用的地址。
  const localAvatar = !/^(cloud|https):\/\//i.test(avatarUrl) || /^https:\/\/(tmp|usr|localhost|127\.0\.0\.1)([:/]|$)/i.test(avatarUrl)
  if (avatarUrl && uploadedAvatar && uploadedAvatar.path === avatarUrl && uploadedAvatar.openid === currentOpenid) {
    avatarUrl = uploadedAvatar.fileID
  } else if (avatarUrl && localAvatar) {
    const suffix = avatarUrl.match(/\.(jpg|jpeg|png|webp)$/i)
    const filename = Date.now() + '-' + Math.random().toString(36).slice(2) + (suffix ? suffix[0] : '.jpg')
    try {
      const upload = await wx.cloud.uploadFile({ cloudPath: 'avatars/' + filename, filePath: avatarUrl })
      avatarUrl = upload.fileID
    } catch (err) {
      throw new Error('avatar_upload_failed')
    }
    if (!avatarUrl) throw new Error('avatar_upload_failed')
    uploadedAvatar = { path: profile.avatarUrl.trim(), openid: currentOpenid, fileID: avatarUrl }
  }
  const payload = { nickname }
  if (profile.avatarUrl !== undefined) payload.avatarUrl = avatarUrl
  let result
  try {
    result = await request('saveMyProfile', payload)
  } catch (err) {
    if (!err.transportFailed) throw err
    // 超时可能发生在云端提交之后，先按本次提交的字段核实。
    result = await request('getMyProfile').catch(() => null)
    const saved = result && result.profile
    if (!saved || saved.nickname !== nickname || (payload.avatarUrl !== undefined && saved.avatarUrl !== avatarUrl)) {
      throw new Error('save_unconfirmed')
    }
  }
  currentOpenid = result.profile.openid
  uploadedAvatar = null
  return result.syncPending ? { ...result.profile, syncPending: true } : result.profile
}

function getRoom(roomId) {
  return request('getRoom', { roomId: roomId }).then(function (data) {
    return data.room
  })
}

function getRoomByCode(code) {
  return request('getRoomByCode', { code: code }).then(function (data) {
    return data.room
  })
}

function listRooms(status) {
  return request('listRooms', { status: status || '' }).then(function (data) {
    return data.rooms || []
  })
}

async function addPlayer(roomId) {
  const data = await request('addPlayer', { roomId })
  const openid = data.profile && data.profile.openid
  // 建房回包丢失后，用户也可能从未结算列表或通过分享直接进入该房间。
  if (openid && data.room.createRequestId && pendingRoomRequest(openid) === data.room.createRequestId) {
    setRoomRequest(openid, '')
  }
  if (openid) currentOpenid = openid
  return data
}

function addRound(roomId, sourceId, targetId, amount, requestId) {
  return request('addRound', {
    roomId: roomId,
    sourceId: sourceId,
    targetId: targetId,
    amount: amount,
    requestId
  }).then(function (data) {
    return data.room
  })
}

function getSettlementPreview(roomId) {
  return request('getSettlement', { roomId })
}

function getSettlement(roomId) {
  return getSettlementPreview(roomId).then(function (data) {
    return data.settlementList || []
  })
}

function finishRoom(roomId, revision) {
  return request('finishRoom', { roomId, revision }).then(function (data) {
    return {
      room: data.room,
      game: data.game
    }
  })
}

function getRoomQRCode(roomId) {
  return request('getRoomQRCode', { roomId: roomId }).then(function (data) {
    return {
      fileID: data.fileID || '',
      tempFileURL: data.tempFileURL || ''
    }
  })
}

async function downloadRoomCode(roomId) {
  try {
    const { fileID, tempFileURL } = await getRoomQRCode(roomId)
    if (fileID) {
      try {
        const { tempFilePath } = await wx.cloud.downloadFile({ fileID })
        if (!tempFilePath) throw new Error('room_qr_failed')
        await wx.getImageInfo({ src: tempFilePath })
        return tempFilePath
      } catch (err) {
        if (!tempFileURL) throw err
      }
    }
    if (tempFileURL) {
      const image = await wx.getImageInfo({ src: tempFileURL })
      if (image.path) return image.path
    }
  } catch (err) {
    console.error('download room code failed', err)
  }
  throw normalizeError({ error: 'room_qr_failed' })
}

module.exports = {
  FUNCTION_NAME: FUNCTION_NAME,
  request: request,
  getErrorMessage: getErrorMessage,
  getErrorDetail: getErrorDetail,
  ping: ping,
  getMyProfile: getMyProfile,
  saveMyProfile: saveMyProfile,
  createRoom: createRoom,
  takeCreatedRoom,
  getRoom: getRoom,
  getRoomByCode: getRoomByCode,
  listRooms: listRooms,
  addPlayer: addPlayer,
  addRound: addRound,
  getSettlementPreview,
  getSettlement: getSettlement,
  finishRoom: finishRoom,
  getRoomQRCode: getRoomQRCode
}
