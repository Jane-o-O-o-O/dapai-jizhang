var storage = require('../../utils/storage')
var api = require('../../utils/api')
var qrcode = require('../../utils/qrcode')
var roomEntry = require('../../utils/room-entry')
const interaction = require('../../utils/interaction')

Page({
  data: {
    theme: 'light',
    roomId: '',
    pendingRoomCode: '',
    myPlayerId: '',
    room: { players: [], rounds: [], status: 'playing' },
    displayRounds: [],
    showNumpad: false,
    scoringPlayer: {},
    scoreInput: '',
    keyboardHeight: 0,
    showQR: false,
    qrRows: [],
    qrImageUrl: '',
    qrLoading: false,
    qrError: '',
    showProfileModal: false,
    profileNickname: '',
    profileAvatarUrl: '',
    showSettlement: false,
    settlementList: []
  },

  onLoad: function (options) {
    var theme = wx.getStorageSync('poker_theme') || 'light'
    var entry = roomEntry.getEntryFromOptions(options)
    this.setData({ theme: theme, roomId: entry.roomId, pendingRoomCode: entry.roomCode || '' })
    this.setNavBar(theme)
  },

  onShow: function () {
    this.roomVisible = true
    interaction.listenForEscape(this)
    if (!this.data.showProfileModal && this.data.room.status === 'playing') this.enterRoom()
  },

  onHide: function () {
    this.roomVisible = false
    interaction.stopListening(this)
    this.stopRoomSync()
  },

  onUnload: function () {
    this.onHide()
    clearTimeout(this.submitTimer)
    clearTimeout(this.backTimer)
    this.unloaded = true
  },

  onKeyboardHeightChange: interaction.onKeyboardHeightChange,

  onEscape() {
    if (this.data.showNumpad) this.onCloseNumpad()
    else if (this.data.showQR) this.onCloseQR()
    else if (this.data.showSettlement) this.onCloseSettlement()
    else if (this.data.showProfileModal) this.onLeaveRoom()
  },

  stopTap() {},

  async enterRoom() {
    if (this.entering || this.unloaded || this.leaving) return
    this.entering = true
    wx.showLoading({ title: '进入中', mask: true })
    try {
      if (!this.data.roomId) {
        const room = await api.getRoomByCode(this.data.pendingRoomCode)
        if (this.unloaded) return
        this.setData({ roomId: room.id, pendingRoomCode: '' })
      }

      // 扫码、分享、房间码和重进都由云函数确认微信身份和座位。
      const result = await api.addPlayer(this.data.roomId)
      if (this.unloaded) return
      const profile = result.profile || await api.getMyProfile()
      if (!profile || !profile.openid || result.player.openid !== profile.openid) {
        throw new Error('openid_required')
      }
      this.openid = profile.openid
      storage.saveUserProfile(profile)
      this.setData({ showProfileModal: false, keyboardHeight: 0 })
      this.applyRemoteRoom(result.room)
      if (this.roomVisible) this.startRoomSync()
    } catch (err) {
      if (this.unloaded) return
      if (err.code === 'room_finished' && this.openid) {
        await this.pollRoom()
        if (this.data.room.status === 'finished') return
      }
      if (err.code === 'profile_required') {
        this.nicknameDraft = undefined
        const profile = err.response.profile || {}
        this.setData({
          showProfileModal: true,
          profileNickname: profile.nickname || '',
          profileAvatarUrl: profile.avatarUrl || ''
        })
        return
      }
      const canRetry = !['room_finished', 'room_not_found', 'room_code_required'].includes(err.code)
      wx.showModal({
        title: '进入房间失败',
        content: api.getErrorMessage(err, '请检查网络后重试'),
        showCancel: canRetry,
        cancelText: '返回',
        confirmText: canRetry ? '重试' : '返回首页',
        success: res => {
          if (res.confirm && canRetry) this.enterRoom()
          else this.onLeaveRoom()
        }
      })
    } finally {
      wx.hideLoading()
      this.entering = false
    }
  },

  onLeaveRoom: function () {
    if (this.leaving || this.savingProfile || this.unloaded) return
    this.leaving = true
    clearTimeout(this.submitTimer)
    clearTimeout(this.backTimer)
    wx.reLaunch({ url: '/pages/index/index', fail: () => { this.leaving = false } })
  },

  setNavBar: function (theme) {
    if (theme === 'dark') {
      wx.setNavigationBarColor({ frontColor: '#ffffff', backgroundColor: '#0a0a0a' })
    } else {
      wx.setNavigationBarColor({ frontColor: '#000000', backgroundColor: '#f5f0e8' })
    }
  },


  startRoomSync: function () {
    if (!this.data.roomId || this.data.room.status !== 'playing') return
    this.stopRoomSync()

    if (!this.startRoomWatch()) {
      this.startRoomPolling()
    }
  },

  stopRoomSync: function () {
    this.syncVersion = (this.syncVersion || 0) + 1
    clearTimeout(this.watchTimeout)
    if (this.roomWatcher) {
      try {
        this.roomWatcher.close()
      } catch (err) {
        console.error('close room watcher failed', err)
      }
      this.roomWatcher = null
    }

    this.stopRoomPolling()
  },

  stopRoomPolling() {
    clearInterval(this.roomPollTimer)
    this.roomPollTimer = null
    this.pollRequest = null
  },

  startRoomWatch: function () {
    var that = this
    const version = this.syncVersion
    if (!wx.cloud || !wx.cloud.database) return false

    try {
      var db = wx.cloud.database()
      this.watchTimeout = setTimeout(() => this.startRoomPolling(), 5000)
      this.roomWatcher = db.collection('poker_rooms').doc(this.data.roomId).watch({
        onChange: function (snapshot) {
          if (!that.roomVisible || version !== that.syncVersion) return
          clearTimeout(that.watchTimeout)
          var room = that.getRoomFromSnapshot(snapshot)
          if (!room) return that.startRoomPolling()
          that.stopRoomPolling()
          that.applyRemoteRoom(room)
        },
        onError: function (err) {
          if (version !== that.syncVersion) return
          clearTimeout(that.watchTimeout)
          console.error('room watch failed', err)
          if (!that.roomPollTimer) that.startRoomPolling()
        }
      })
      return true
    } catch (err) {
      clearTimeout(this.watchTimeout)
      console.error('start room watch failed', err)
      this.roomWatcher = null
      return false
    }
  },

  startRoomPolling: function () {
    var that = this
    if (!this.roomVisible || this.roomPollTimer || this.data.room.status !== 'playing') return

    this.roomPollTimer = setInterval(function () {
      that.pollRoom()
    }, 2000)
  },

  async pollRoom() {
    if (this.pollRequest || !this.data.roomId || !this.roomVisible) return
    const request = api.getRoom(this.data.roomId)
    this.pollRequest = request
    try {
      const room = await request
      if (this.pollRequest === request) this.applyRemoteRoom(room)
    } catch (err) {
      console.error('poll room failed', err)
    } finally {
      if (this.pollRequest === request) this.pollRequest = null
    }
  },

  getRoomFromSnapshot: function (snapshot) {
    var docs = (snapshot && snapshot.docs) || []
    var doc = docs[0] || (snapshot && (snapshot.doc || snapshot.data))
    if (!doc) return null

    var room = Object.assign({}, doc)
    room.id = room.id || room._id || this.data.roomId
    delete room._id
    delete room._openid
    return room
  },

  applyRemoteRoom: function (room) {
    if (this.unloaded || !room || room.id !== this.data.roomId) return
    const current = this.data.room
    if (current.id === room.id) {
      if (current.revision && (room.revision || 0) <= current.revision) return
      if (!current.revision && !room.revision && room.updatedAt < current.updatedAt) return
    }

    const players = room.players.map(player => ({
      ...player,
      initial: Array.from(player.name || '')[0] || '?'
    }))
    const mine = players.find(player => player.openid && player.openid === this.openid)
    const myPlayerId = mine ? mine.id : ''
    const viewRoom = { ...room, players }
    const patch = {
      myPlayerId,
      room: viewRoom,
      displayRounds: this.buildDisplayRounds(viewRoom, myPlayerId)
    }
    if (this.data.showNumpad) {
      const target = players.find(player => player.id === this.data.scoringPlayer.id)
      if (target && mine && target.id !== myPlayerId) patch.scoringPlayer = target
      else patch.showNumpad = false
    }
    if (this.data.showSettlement && room.revision > this.settlementRevision && room.status === 'playing') {
      patch.showSettlement = false
      wx.showToast({ title: '房间已更新，请重新结算', icon: 'none' })
    }
    if (room.status === 'finished') {
      this.stopRoomSync()
      patch.showNumpad = false
      patch.showSettlement = false
      patch.showQR = false
    }
    if (this.data.showNumpad && patch.showNumpad === false) wx.hideKeyboard()
    this.setData(patch)
    try {
      if (mine && room.status === 'finished') storage.archiveRoom(room)
      else storage.saveRoom(room)
    } catch (err) {
      console.error('cache room failed', err)
      wx.showToast({ title: '本机存储不足，房间已同步到云端', icon: 'none' })
    }
  },

  onChooseProfileAvatar: function (e) {
    if (e.detail.avatarUrl) this.setData({ profileAvatarUrl: e.detail.avatarUrl })
  },

  onRemoveProfileAvatar: function () {
    this.setData({ profileAvatarUrl: '' })
  },

  onNicknameInput: interaction.onNicknameInput,

  onSaveTap() {
    interaction.submitOnTap(this, this.onSaveInvitedProfile, this.data.profileNickname)
  },

  async onSaveInvitedProfile(e) {
    clearTimeout(this.submitTimer)
    if (this.savingProfile || this.entering || !this.data.showProfileModal || this.leaving) return
    const nickname = interaction.submittedValue(e, '', 'nickname').trim()
    const avatarUrl = this.data.profileAvatarUrl
    if (!nickname) {
      wx.showToast({ title: '请输入昵称', icon: 'none' })
      return
    }

    this.setData({ profileNickname: nickname })
    this.savingProfile = true
    wx.hideKeyboard()
    try {
      const saved = await interaction.withLoading('保存中', () => api.saveMyProfile({ nickname, avatarUrl }))
      if (this.unloaded) return
      storage.saveUserProfile(saved)
      this.setData({ profileAvatarUrl: saved.avatarUrl })
    } catch (err) {
      wx.showToast({ title: api.getErrorMessage(err, '保存失败，请重试'), icon: 'none' })
      return
    } finally {
      this.savingProfile = false
    }
    if (!this.unloaded) await this.enterRoom()
  },

  buildDisplayRounds: function (room, myPlayerId) {
    var players = room.players || []
    var playersById = {}
    for (var i = 0; i < players.length; i++) {
      playersById[players[i].id] = players[i]
    }

    var roundGroups = {}
    var sourceRounds = room.rounds || []
    var periodStartTime = 0
    var periodIndex = -1
    var periodDuration = 2 * 60 * 1000

    for (var g = 0; g < sourceRounds.length; g++) {
      var createdAt = sourceRounds[g].createdAt || 0
      if (periodIndex < 0 || createdAt - periodStartTime >= periodDuration) {
        periodIndex++
        periodStartTime = createdAt
      }
      roundGroups[sourceRounds[g].id] = periodIndex
    }

    var rounds = sourceRounds.slice().reverse()
    var displayRounds = []
    for (var j = 0; j < rounds.length; j++) {
      var round = rounds[j]
      var scores = round.scores || {}
      var sourceId = ''
      var targetId = ''
      var amount = Math.abs(round.amount || 0)

      for (var pid in scores) {
        if (scores[pid] < 0) sourceId = pid
        if (scores[pid] > 0) {
          targetId = pid
          if (!amount) amount = Math.abs(scores[pid])
        }
      }

      var source = playersById[sourceId] || { name: '未知', avatarUrl: '' }
      var target = playersById[targetId] || { name: '未知', avatarUrl: '' }
      var sourceName = source.name || '未知'
      var nextRound = rounds[j + 1]
      var periodGroup = roundGroups[round.id]

      displayRounds.push({
        id: round.id,
        hasPeriodGap: !!nextRound && periodGroup !== roundGroups[nextRound.id],
        isMine: sourceId === myPlayerId,
        actorName: sourceName,
        actorAvatarUrl: source.avatarUrl || '',
        actorInitial: source.initial || sourceName.charAt(0),
        targetName: target.name || '未知',
        amount: amount,
        timeText: storage.formatDate(round.createdAt, 'YYYY-MM-DD HH:mm:ss')
      })
    }

    return displayRounds
  },

  onPlayerAvatarError: function (e) {
    const index = e.currentTarget.dataset.index
    const player = this.data.room.players[index]
    if (player && player.id === e.currentTarget.dataset.id) {
      this.setData({ ['room.players[' + index + '].avatarUrl']: '' })
    }
  },

  onScoringAvatarError: function () {
    this.setData({ 'scoringPlayer.avatarUrl': '' })
  },

  // ========== 头像点击 → 转分 ==========

  onTapPlayer(e) {
    const { room, myPlayerId, showNumpad, showSettlement, showQR } = this.data
    if (this.writingRoom || showNumpad || showSettlement || showQR || !myPlayerId || room.status !== 'playing') return
    const player = room.players.find(item => item.id === e.currentTarget.dataset.id)
    if (!player || player.id === myPlayerId) return

    this.pendingScore = null
    this.setData({ showNumpad: true, scoringPlayer: player, scoreInput: '', keyboardHeight: 0 })
  },

  onCloseNumpad() {
    if (this.writingRoom) return
    wx.hideKeyboard()
    this.setData({ showNumpad: false, keyboardHeight: 0 })
  },

  onScoreInput(e) {
    this.setData({ scoreInput: e.detail.value })
  },

  async onConfirmScore(event) {
    const { room, myPlayerId, scoringPlayer, scoreInput, showNumpad } = this.data
    if (!showNumpad || this.writingRoom || room.status !== 'playing') return
    const input = interaction.submittedValue(event, scoreInput).trim()
    if (!/^(?:\d{1,6}(?:\.\d{1,2})?|\.\d{1,2})$/.test(input) || Number(input) === 0) {
      wx.showToast({ title: api.getErrorMessage({ code: 'amount_invalid' }), icon: 'none' })
      return
    }

    const targetId = scoringPlayer.id
    if (!myPlayerId || myPlayerId === targetId || !room.players.some(p => p.id === targetId)) {
      wx.showToast({ title: '请重新选择玩家', icon: 'none' })
      return
    }
    const amount = Number(input)
    // 网络超时后按原值重试沿用请求号，新的记分弹窗重新生成。
    if (!this.pendingScore || this.pendingScore.amount !== amount) {
      this.pendingScore = { amount, requestId: storage.genId() }
    }
    this.writingRoom = true
    this.setData({ scoreInput: input })
    wx.hideKeyboard()
    try {
      const updated = await interaction.withLoading('保存中', () =>
        api.addRound(room.id, myPlayerId, targetId, amount, this.pendingScore.requestId))
      if (this.unloaded) return
      this.setData({ showNumpad: false, keyboardHeight: 0 })
      this.applyRemoteRoom(updated)
    } catch (err) {
      if (!this.unloaded) wx.showToast({ title: api.getErrorMessage(err, '保存失败，请重试'), icon: 'none' })
    } finally {
      this.writingRoom = false
    }
  },

  async onDeleteRound(e) {
    const roundId = e.currentTarget.dataset.id
    const { room, myPlayerId } = this.data
    if (this.writingRoom || !myPlayerId || room.status !== 'playing' || !room.rounds.some(r => r.id === roundId)) return
    this.writingRoom = true
    try {
      const result = await wx.showModal({ title: '确认删除', content: '删除这条记录？' })
      if (!result.confirm || this.unloaded || this.data.room.status !== 'playing') return
      const updated = await interaction.withLoading('删除中', () => api.deleteRound(room.id, roundId))
      this.applyRemoteRoom(updated)
    } catch (err) {
      if (!this.unloaded) wx.showToast({ title: api.getErrorMessage(err, '删除失败'), icon: 'none' })
    } finally {
      this.writingRoom = false
    }
  },

  // ========== 房间号 ==========

  onShowQR: function () {
    if (this.data.showQR || this.data.room.status !== 'playing' || this.writingRoom) return
    var code = this.data.room.name || ''
    var rows = []
    try {
      rows = qrcode.createRows('poker_room:' + code)
    } catch (err) {
      wx.showToast({ title: '二维码生成失败', icon: 'none' })
    }
    this.setData({ showQR: true, qrRows: rows, qrError: '' })
    this.loadOfficialQRCode()
  },

  loadOfficialQRCode: function () {
    var that = this
    if (!this.data.roomId || this.data.qrImageUrl || this.data.qrLoading) return

    this.setData({ qrLoading: true, qrError: '' })
    api.getRoomQRCode(this.data.roomId).then(function (result) {
      if (that.unloaded) return
      that.setData({
        qrImageUrl: result.tempFileURL || result.fileID || '',
        qrLoading: false,
        qrError: result.tempFileURL || result.fileID ? '' : '小程序码暂不可用'
      })
    }).catch(function (err) {
      if (that.unloaded) return
      console.error('load official qrcode failed', err)
      that.setData({
        qrLoading: false,
        qrError: api.getErrorMessage(err, '小程序码暂不可用')
      })
    })
  },

  onQRCodeError() {
    this.setData({ qrImageUrl: '', qrLoading: false, qrError: '小程序码加载失败，请用下方房间号进入' })
  },

  onCloseQR: function () {
    this.setData({ showQR: false })
  },

  onCopyRoomName: function () {
    wx.setClipboardData({
      data: this.data.room.name,
      success: function () { wx.showToast({ title: '已复制房间号', icon: 'success' }) }
    })
  },

  onShareAppMessage: function () {
    var room = this.data.room || {}
    var roomId = this.data.roomId || room.id || ''
    var roomName = room.name || ''

    return {
      title: roomName ? '加入房间 ' + roomName : '加入房间',
      path: '/pages/room/room?id=' + encodeURIComponent(roomId)
    }
  },

  // ========== 结算 ==========

  async onSettlement() {
    const { room, showSettlement } = this.data
    if (this.writingRoom || showSettlement || room.status !== 'playing') return
    if (room.players.length < 2) {
      wx.showToast({ title: '至少需要2名玩家', icon: 'none' })
      return
    }
    this.writingRoom = true
    try {
      const snapshot = await interaction.withLoading('结算中', () => api.getSettlementPreview(room.id))
      if (this.unloaded || this.data.room.status !== 'playing') return
      const revision = snapshot.revision === undefined ? (room.revision || 0) : snapshot.revision
      if (revision < this.data.room.revision) {
        wx.showToast({ title: '房间已更新，请重新结算', icon: 'none' })
        return
      }
      if (!Array.isArray(snapshot.settlementList)) throw new Error('invalid_settlement')
      this.settlementRevision = revision
      const settlementList = Array.from(snapshot.settlementList, (entry, index) => ({
        id: index, from: entry.from, to: entry.to, amount: entry.amount
      }))
      this.setData({ settlementList, showSettlement: true })
    } catch (err) {
      wx.showToast({ title: api.getErrorMessage(err, '结算失败'), icon: 'none' })
    } finally {
      this.writingRoom = false
    }
  },

  onCloseSettlement() {
    if (!this.writingRoom) this.setData({ showSettlement: false })
  },

  async onConfirmEndRoom() {
    if (this.writingRoom || !this.data.showSettlement || this.data.room.status !== 'playing') return
    this.writingRoom = true
    try {
      const answer = await wx.showModal({ title: '结束房间', content: '确定结束当前房间？' })
      if (!answer.confirm || this.unloaded || !this.data.showSettlement) return
      const result = await interaction.withLoading('结束中', () =>
        api.finishRoom(this.data.roomId, this.settlementRevision))
      if (this.unloaded) return
      this.applyRemoteRoom(result.room)
      wx.showToast({ title: '已结束', icon: 'success' })
      this.backTimer = setTimeout(() => this.onLeaveRoom(), 1500)
    } catch (err) {
      if (this.unloaded) return
      if (err.code === 'room_changed' || err.code === 'room_finished') {
        this.setData({ showSettlement: false })
        await this.pollRoom()
      }
      wx.showToast({ title: api.getErrorMessage(err, '结束失败'), icon: 'none' })
    } finally {
      this.writingRoom = false
    }
  }
})
