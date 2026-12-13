'use strict';
// 示例插件：默认不启用；启用后只在日志里记一条入库结果。
module.exports = {
  name: '示例：入库日志',
  setup(api) {
    api.on('settle', async (info) => {
      api.log('入库完成：', info && info.name, info && info.dir);
    });
  },
};
