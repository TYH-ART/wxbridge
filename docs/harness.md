# 微信大肥鱼

WXbridge 保持唯一的微信登录。桌面端的 dsh-plugin-weixin 使用本机文本接口，收发的都是虚拟用户 wxbridge-owner@im.wechat 的消息。插件不持有真实微信凭证。桌面端模型仍可能把对话、记忆和所调用工具的结果交给模型服务商。

## 使用

- 默认保存笔记。发送「大肥鱼」或「大肥鱼，今天聊点什么」开始聊天。之后 10 分钟没有新聊天就恢复记笔记。视频、附件、引用保存和转写继续由 WXbridge 处理。
- 单独发送「在吗」「在」「干啥呢」「你好」「嗨」「哈喽」「早安」等问候也能唤醒，问候原文会交给大肥鱼回复。单独发「退下吧」「滚」「拜拜」「撤吧」「再见」「晚安」等可退出。允许句尾标点。「在公司开会」「滚动更新」不会切换模式。需要带问题唤醒时请用「大肥鱼，问题」。仅适用于微信本人私聊。
- 进入聊天后，桌面插件可按自身设置主动发文字，最长到最后一次聊天后的 24 小时。微信仍可能限制投递。发送「退出聊天」或「关闭大肥鱼」立即停止接收后续回复和主动消息，直到下次唤醒。
- 宿主离线时先打开 DeepSeek Harness，再重新发送。排队消息只等 10 分钟。旧的豆包唤醒和本地聊天记忆库已停用。升级不会自动删除原库。
- 本地接口只转发文字。不要把端口开放给其他设备。只为自己的微信配置此功能，检查桌面端的工具权限和审批设置。

## 单人 Mac + Docker 部署

1. 启用 Obsidian 模式，让 OBSIDIAN_MEMO_ALLOWED_SENDERS 只包含本人的一个 @im.wechat 私聊 ID。关闭发现模式。安装 DeepSeek Harness 桌面端及 dsh-plugin-weixin（已测试 1.5.15），配置模型和陪聊人设，退出桌面客户端。无需微信扫码。
2. 在 WXbridge 部署目录执行 `node scripts/connect-harness.mjs`。脚本从 DSH_HOME 或 ~/.dsh 读取插件目录，生成本地密钥，写入 .env 和插件的 wxbridge 虚拟账号。已有绑定时会停止。不要提交这些文件。
3. 将下面的配置合并进 docker-compose.override.yml，保留原有服务配置。容器使用仓库的 env_file 读取 .env。

```yaml
services:
  wxbridge:
    ports:
      - "127.0.0.1:17864:17864"
    environment:
      WXBRIDGE_HARNESS_BIND: container
```

4. 执行 `docker compose up -d --build wxbridge`，重新打开桌面应用。只使用 wxbridge 这个本地账号。插件若配置了白名单，允许 wxbridge-owner@im.wechat。发「大肥鱼」再发 /diag 检查。请勿在桌面插件中再次扫码绑定真实账号。
5. 停用时先退出聊天，在桌面端暂停虚拟账号，移除 .env 中 WXBRIDGE_HARNESS_KEY 和端口映射后重建容器。未配置密钥时不启动接口。
