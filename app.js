const storage = require('./utils/storage')

App({
  onLaunch: function () {
    if (wx.cloud) {
      wx.cloud.init({
        env: 'cloud1-d3g82yzmu88423dca',
        traceUser: true
      })
    }

    if (wx.getUpdateManager) {
      const manager = wx.getUpdateManager()
      manager.onUpdateReady(() => {
        wx.showModal({
          title: '新版本已准备好',
          content: '更新会重新打开小程序，请先确认当前记分已经保存。',
          confirmText: '更新',
          cancelText: '稍后',
          success: result => {
            if (result.confirm) manager.applyUpdate()
          }
        })
      })
    }

    try {
      storage.init()
    } catch (err) {
      console.error('local storage initialization failed', err)
      wx.showToast({ title: '本机缓存不可用，请留意记分同步状态', icon: 'none' })
    }
  },

  globalData: {
    userInfo: null
  }
})
