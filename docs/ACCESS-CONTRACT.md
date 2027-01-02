# 授权核心 v1 接口约定

本约定补充购买规格，供插件与授权服务共用。名额只计电脑（macOS、Windows、Linux），最多 3 台。电脑激活时本机已占名额则刷新，否则仅在有空位时激活；手机和平板（iOS、Android）不占名额，随时可以激活和续期。

- `src/license/format.ts` 导出 `generateCode`、`normalizeCode`、`codeDigest`、`deviceDigest`、`signLease(payload, seed)`、`verifyLease(token, keys)`。非法输入抛错；公钥表按 `kid` 映射至无填充 base64url 原始 32 字节公钥。私钥输入为 32 字节种子。签名覆盖 UTF-8 JSON 原始字节，不重排字段验签。摘要与随机设备 ID 均为小写十六进制。
- 租约使用购买规格的字段名及秒数；所有状态带 `rnb`，仅 `active` 带 `exp`。过期不是签名错误，过期租约可提交续期。测试向量的种子仅用于测试，不对应内置开发公钥。
- 所有请求使用 JSON POST。`/v1/activate` 接收 `{code, dev, platform, pluginVersion}`，`code` 为规范化的 16 字符；`/v1/renew` 接收 `{lease, platform?}`，`/v1/release` 接收 `{lease}`。新版插件在续期时发送平台以兼容旧服务。服务端按已存绑定判断续期资格，并保留激活时记录的平台。首次激活从本次响应的签名租约建立许可身份；续期与解除必须匹配请求时仍在使用的许可与设备。
- 同一台设备上的笔记库共用一份本地租约。请求途中若另一个库换了本地租约（例如续期成功），本次的 `active` 响应和错误响应一律作废，不覆盖新租约。终止响应（`released` / `revoked`）则不同：每次激活都在共享存储写入一个随机激活标记（`tangrow:binding:v1`），续期不改它。只要许可相同、激活标记与请求开始时一致，说明本地租约只是同一次激活的续期，仍清除本机绑定；本地租约已被其他库清除、且激活标记未变时，本次操作照常算成功。许可不同或激活标记已变，说明请求期间重新激活过（之后即使又解除了绑定），终止响应作废，并且在通知监听者之前就判定，不会先发出 `released` / `revoked`。服务端通过已签名的绑定编号识别重新激活，本地通过激活标记区分跨库请求，即使旧格式租约的字节相同也能识别这次激活。激活标记不是字符串时视为无法读取，按没有标记处理，下一次激活会覆盖它。
- 成功响应为 200 `{lease, devices, deviceLimit, mobileDevices}`。电脑名额已满返回 409 `{error:"device_limit", devices, deviceLimit, mobileDevices}`。`devices` 只列占名额的设备，`deviceLimit` 是它的上限；`mobileDevices` 列出不占名额的手机和平板。1.0.1 及更早的插件忽略 `mobileDevices`，仍按 `devices` 显示已用名额。响应里没有 `mobileDevices` 表示服务端尚未区分，此时 `devices` 含全部设备。设备条目 `{platform, lastRenewedAt, isCurrent}` 只用于展示，最近续期为 Unix 秒，平台枚举为 `macOS | Windows | Linux | iOS | Android`；服务端记录的平台无法识别时为 `null`，插件显示为未知设备。
- 许可有效时，对缺失、已解绑或已被替换的设备绑定请求续期或解绑，服务端均返回 200、签名的 `released` 租约和空的 `devices`。即使还有空位、请求携带平台，也需要用当前有效的兑换码重新激活。首次成功解除有效许可的当前绑定可返回剩余设备列表，重试时列表为空。许可已撤销时，续期返回签名的 `revoked`，解绑返回签名的 `released`，两者的设备列表均为空。
- 插件通过 `plugin.access` 使用 `snapshot(now?)`（`state, remainingMs, expiresAt`，毫秒；无截止时间用 `null`）、`canUse(now?)`、`hasLease()`、`startTrial()`、异步 `activate(code)`、`renew()`、`release()`。状态名为 `active, trial, needs_network, expired, not_started`。操作返回 `{ok:true}` 或 `{ok:false,error}`。已有本机租约时，换码须先解除本机绑定。
- `deviceList` 缓存当前实例最近获取的设备列表，未获取为 `null`。`deviceLimitReached` 标识来自 409 的列表。从门禁进入设置中心时可直接查看这份列表，包含占用名额的电脑、不占名额的手机和平板，以及最近使用日期。
- `subscribe(listener)` 返回取消订阅函数。`released` / `revoked` 为同步的移除前通知，订阅方须在返回前捕获草稿；`change` 表示状态或设备信息需要重读。宿主启动 `start()`，卸载 `dispose()`。生产服务地址与公钥须在发布前配置，真机存储共享与升级保留须独立验收。
