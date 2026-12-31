// magpie-chat-panel：在 magpie 窗口里加一个「聊天」页面。
//
// 两件事：
//   1. 作为 OpenCode v1 插件被 magpie 的 Bun 宿主加载。宿主调用 server(input, options)
//      时把插件选项（含 magpie.page.service 的端口）交给我们，我们在此时启动本地 HTTP 服务。
//   2. 本地服务既托管聊天界面（ui/），也提供 /api/*：读取网关 /v1/models、转发
//      /v1/chat/completions 的流式回复、把聊天窗口（会话）保存到 magpie 的配置目录。
//
// 页面本身跑在 sandbox="allow-scripts" 的 iframe 里（没有网络、存储），所以
// page/ 下只是一个「带路页」：它通过 bridge 拿到 magpie.service（magpie web 在
// 自己域名下替本服务做的转发，带页面 token），然后把自己导航过去。真正的界面由
// 本插件的服务提供。

import { startServer } from "./lib/server.mjs";

let starting = null;

function ensureServer(options) {
  if (!starting) {
    starting = startServer({ options: options && typeof options === "object" ? options : {} }).catch((err) => {
      starting = null;
      throw err;
    });
  }
  return starting;
}

export default {
  id: "magpie-chat-panel",
  server: async (_input, options) => {
    // 在宿主加载插件时就把服务起好，并等它真正开始监听（失败会让宿主记下加载错误）。
    await ensureServer(options);
    return {};
  },
};