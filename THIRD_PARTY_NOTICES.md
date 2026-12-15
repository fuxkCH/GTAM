# 第三方组件

## ws

- 用途：原生 proxy 上的 WebSocket 握手、消息分帧、流控与连接关闭，避免自行实现协议。
- 固定版本：8.23.1。
- 来源：npm 官方注册表中的 ws 包，下载文件为 ws-8.23.1.tgz。
- 完整性：sha512-1rzWDSN0NOi3tpwgHsQExjWRoKUGtjCkJ2gZRaaRtzhYLboMytOI9pj9PU7yCgY37auqdd4OyLofZDbkeuZmPA==。
- 许可：MIT；原始版权与许可文本完整保留在 vendor/ws/LICENSE。
- 原包 19 个文件保留在 vendor/ws，没有执行安装脚本，也没有安装可选原生扩展。插件安装包直接包含所需文件，用户无需额外执行 npm install。
