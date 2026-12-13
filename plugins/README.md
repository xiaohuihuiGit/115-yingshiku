# 插件目录

每个插件是一个 `plugins/<名字>.js`，导出：

```js
module.exports = {
  name: '我的插件',
  setup(api) {
    api.on('settle', async (info) => {
      api.log('入库完成', info.name, info.dir);
    });
  },
};
```

可用钩子：

- `settle`：入库成功后触发，参数 `{ id, name, dir, size, mode, auto }`（已接入）
- `search`：搜索完成后触发（预留，后续接入）
- `subtitle`：字幕挂载完成后触发（预留，后续接入）

启用方式：设置 → 生态接入 → 插件，或 `POST /api/plugins` `{ "enabled": ["example"] }`。
插件文件在本机执行，只启用自己看过的代码；加载失败只影响该插件，不会拖垮主站。
