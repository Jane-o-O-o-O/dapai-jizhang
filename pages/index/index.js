const storage = require('../../utils/storage')
const api = require('../../utils/api')
const roomEntry = require('../../utils/room-entry')
const interaction = require('../../utils/interaction')

function cacheProfile(profile) {
  try {
    storage.saveUserProfile(profile)
  } catch (err) {
    console.error('cache profile failed', err)
  }
}

Page({

  data: {
    theme: 'light',
    profile: { nickname: '', avatarUrl: '' },
    userStats: { totalGames: 0, winCount: 0, winRate: 0 },
    activeRooms: [],
    showEditModal: false,
    showJoinModal: false,
    keyboardHeight: 0,
    joinRoomCode: '',
    editNickname: '',
    editAvatarUrl: '',
    focusNickname: false
  },

  onLoad(options) {
    if (options.create === '1') {
      this.createAfterSave = true
      this.editProfile({})
    }
  },

  onShow: function () {
    this.navigating = false
    interaction.listenForEscape(this)
    var theme = wx.getStorageSync('poker_theme') || 'light'
    this.setData({ theme: theme })
    this.setNavBar(theme)
    const autoFinished = storage.checkAutoFinishRooms()
    if (autoFinished.length) {
      wx.showToast({ title: autoFinished.length + '个房间已自动结算', icon: 'none' })
    }
    this.loadData()
  },

  onHide: function () {
    interaction.stopListening(this)
    this.loadingHome = null
  },

  onUnload() {
    this.onHide()
    clearTimeout(this.submitTimer)
    this.unloaded = true
  },

  onKeyboardHeightChange: interaction.onKeyboardHeightChange,

  onEscape() {
    if (this.data.showEditModal) this.onCloseModal()
    if (this.data.showJoinModal) this.onCloseJoinModal()
  },

  stopTap() {},

  setNavBar: function (theme) {
    if (theme === 'dark') {
      wx.setNavigationBarColor({
        frontColor: '#ffffff',
        backgroundColor: '#0a0a0a'
      })
    } else {
      wx.setNavigationBarColor({
        frontColor: '#000000',
        backgroundColor: '#f5f0e8'
      })
    }
  },

  onToggleTheme: function () {
    var next = this.data.theme === 'light' ? 'dark' : 'light'
    wx.setStorageSync('poker_theme', next)
    this.setData({ theme: next })
    this.setNavBar(next)
  },

  async loadData(savedProfile) {
    const playing = storage.getRooms().filter(room => room.status === 'playing')
    if (!savedProfile) {
      const cached = storage.getUserProfile()
      const cachedRooms = playing.filter(room => room.players.some(p => p.openid && p.openid === cached.openid))
      this.setData({ profile: cached, userStats: storage.getUserStats(), activeRooms: cachedRooms.slice(0, 2) })
    }

    const request = savedProfile ? Promise.resolve(savedProfile) : api.getMyProfile()
    this.loadingHome = request
    try {
      const profile = await request
      if (this.loadingHome !== request) return
      const current = profile || { openid: '', nickname: '', avatarUrl: '' }
      if (!savedProfile) cacheProfile(current)
      this.setData({ profile: current, userStats: storage.getUserStats() })
      // 云端确认缺少昵称后再提示，用户取消后本页不重复弹窗。
      if (!current.nickname && !this.profilePrompted && !this.data.showJoinModal && !this.navigating && !this.creating) {
        this.editProfile(current)
      }
      const rooms = profile ? await api.listRooms('playing') : []
      if (this.loadingHome !== request) return
      const mine = rooms.filter(room => room.players.some(player => player.openid === current.openid))
      this.setData({ activeRooms: mine.slice(0, 2) })
      // 离线时其他成员可能已结算。只补查本机仍标为进行中的房间，保留已删除历史。
      const missing = playing.filter(room => room.players.some(p => p.openid && p.openid === current.openid)
        && !mine.some(active => active.id === room.id))
      for (const summary of missing) {
        if (this.loadingHome !== request) return
        try {
          const room = await api.getRoom(summary.id)
          if (this.loadingHome !== request) return
          if (!room.players.some(p => p.openid === current.openid)) continue
          if (room.status === 'closed') storage.saveRoom(room)
          if (room.status === 'finished') {
            storage.archiveRoom(room)
            this.setData({ userStats: storage.getUserStats() })
          }
        } catch (err) {
          console.error('refresh cached room failed', err)
        }
      }
    } catch (err) {
      console.error('load cloud profile or rooms failed', err)
    }
  },

  async onCreateRoom() {
    if (this.creating || this.navigating || this.data.showEditModal) return
    this.creating = true
    try {
      const room = await interaction.withLoading('创建中', () => api.createRoom(this.data.profile))
      if (this.unloaded) return
      try {
        storage.saveRoom(room)
      } catch (err) {
        console.error('cache created room failed', err)
      }
      this.navigate(roomEntry.createdRoomPath(room.id))
    } catch (err) {
      if (this.unloaded) return
      if (err.code === 'profile_required') {
        this.createAfterSave = true
        this.editProfile(err.response.profile || {})
      } else {
        wx.showToast({ title: api.getErrorMessage(err, '创建失败'), icon: 'none' })
      }
    } finally {
      this.creating = false
    }
  },

  onOpenJoinModal: function () {
    if (this.navigating || this.data.showJoinModal || this.creating) return
    this.setData({
      keyboardHeight: 0,
      showJoinModal: true,
      joinRoomCode: ''
    })
  },

  onCloseJoinModal: function () {
    wx.hideKeyboard()
    this.setData({
      keyboardHeight: 0,
      showJoinModal: false,
      joinRoomCode: ''
    })
  },

  onJoinRoomInput: function (e) {
    const value = roomEntry.normalizeRoomCode(e.detail.value)
    this.setData({ joinRoomCode: value })
    return value
  },

  onJoinByCode: function (event) {
    if (!this.data.showJoinModal) return
    this.openRoom({ roomCode: interaction.submittedValue(event, this.data.joinRoomCode) })
  },

  onScanEnter: function () {
    if (this.scanning || this.navigating) return
    this.scanning = true
    wx.hideKeyboard()
    wx.scanCode({
      onlyFromCamera: false,
      success: res => this.openRoom(roomEntry.getEntryFromScanResult(res)),
      fail: err => {
        if (!/cancel/i.test(err.errMsg || '')) wx.showToast({ title: '扫码失败，请重试', icon: 'none' })
      },
      complete: () => { this.scanning = false }
    })
  },

  openRoom: function (entry) {
    const code = roomEntry.normalizeRoomCode(entry.roomCode)
    if (!entry.roomId && !/^[A-Z0-9]{5}$/.test(code)) {
      wx.showToast({ title: code ? '请输入5位房间码' : '请输入房间码', icon: 'none' })
      return
    }
    const query = entry.roomId ? 'id=' + encodeURIComponent(entry.roomId) : 'code=' + encodeURIComponent(code)
    this.navigate('/pages/room/room?' + query)
  },

  navigate(url) {
    if (this.navigating || this.unloaded) return
    this.navigating = true
    wx.navigateTo({
      url,
      success: () => {
        if (this.data.showJoinModal) this.onCloseJoinModal()
      },
      fail: () => {
        this.navigating = false
        wx.showToast({ title: '页面打开失败，请重试', icon: 'none' })
      }
    })
  },

  goHistory: function () {
    this.navigate('/pages/history/list')
  },

  onEnterRoom: function (e) {
    this.openRoom({ roomId: e.currentTarget.dataset.id })
  },

  onEditProfile: function () {
    if (this.data.showEditModal || this.creating || this.navigating) return
    this.editProfile(this.data.profile)
  },

  editProfile: function (profile) {
    this.profilePrompted = true
    this.nicknameDraft = undefined
    this.setData({
      showEditModal: true,
      keyboardHeight: 0,
      focusNickname: true,
      editNickname: profile.nickname || '',
      editAvatarUrl: profile.avatarUrl || ''
    })
  },

  onCloseModal: function () {
    if (this.savingProfile) return
    clearTimeout(this.submitTimer)
    this.createAfterSave = false
    wx.hideKeyboard()
    this.setData({ showEditModal: false, focusNickname: false, keyboardHeight: 0 })
  },

  onNicknameInput: interaction.onNicknameInput,

  onNicknameBlur: function (e) {
    this.onNicknameInput(e)
    this.setData({ editNickname: e.detail.value, focusNickname: false })
  },

  onSaveTap() {
    interaction.submitOnTap(this, this.onSaveProfile, this.data.editNickname)
  },

  onChooseAvatar: function (e) {
    const avatarUrl = e.detail.avatarUrl
    if (!avatarUrl || this.savingProfile || this.unloaded) return
    if (this.data.showEditModal) {
      this.setData({ editAvatarUrl: avatarUrl })
    } else if (e.currentTarget.dataset.header && !this.data.showJoinModal && !this.navigating && !this.creating) {
      this.editProfile({ ...this.data.profile, avatarUrl })
    }
  },

  onAvatarError: interaction.onAvatarError,

  onRemoveAvatar: function () {
    this.setData({ editAvatarUrl: '' })
  },

  async onSaveProfile(e) {
    clearTimeout(this.submitTimer)
    if (this.savingProfile || !this.data.showEditModal) return
    // 微信昵称可能由键盘直接填入，提交时以原生表单的最终值为准。
    const nickname = interaction.submittedValue(e, '', 'nickname').trim()
    const avatarUrl = this.data.editAvatarUrl
    if (!nickname) {
      wx.showToast({ title: '请输入昵称', icon: 'none' })
      this.setData({ focusNickname: true })
      return
    }

    this.savingProfile = true
    this.loadingHome = null
    wx.hideKeyboard()
    let saved
    try {
      saved = await interaction.withLoading('保存中', () => api.saveMyProfile({ nickname, avatarUrl }))
      if (this.unloaded) return
      cacheProfile(saved)
      this.setData({ showEditModal: false, profile: saved, focusNickname: false, keyboardHeight: 0 })
    } catch (err) {
      wx.showToast({ title: api.getErrorMessage(err, '保存失败'), icon: 'none' })
      return
    } finally {
      this.savingProfile = false
    }
    if (this.createAfterSave) {
      this.createAfterSave = false
      await this.onCreateRoom()
    } else {
      wx.showToast(saved.syncPending
        ? { title: '资料已保存，部分房间待同步', icon: 'none' }
        : { title: '保存成功', icon: 'success' })
      await this.loadData(saved)
    }
  }
})
