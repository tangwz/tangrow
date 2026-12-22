# Tangrow 官网

正式地址是 <https://tangrow.tangwz.com/>。`site/` 可直接作为静态站点的发布目录。默认路径 `/` 是简体中文，`/en/` 是英文，两版共用样式和原生 JavaScript。`/start/` 是发给买家的安装与激活页，只有中文版。

在仓库根目录运行下列命令可本地预览。

```sh
python3 -m http.server 4173 --bind 127.0.0.1 --directory site
```

访问 [中文版](http://127.0.0.1:4173/)、[英文版](http://127.0.0.1:4173/en/) 或 [安装与激活页](http://127.0.0.1:4173/start/)。安装包不进仓库，本地预览时下载按钮会返回 404，打包后才有。

在 [config.js](config.js) 填写带币种的显示价格（`price`）和可选的早鸟价（`earlyBirdPrice`，填写时页面显示早鸟价并划掉原价，清空即结束早鸟），以及小红书商品页、抖音商品页和安装包地址。店铺地址使用完整的 HTTPS URL，安装包地址写相对路径 `./download/tangrow-x.y.z.zip`。没有填写的店铺按钮不显示，两个店铺都没填时显示「店铺链接待公布」。填入后两版一起更新。

分享预览图随本目录维护。两版的 `og:image`、`og:url`、`canonical` 和 `hreflang` 都写正式地址，更换域名时一起修改。页脚「联系作者」目前指向公开 GitHub Issues，订单售后通过购买店铺联系卖家。

## 发布

官网不需要构建。打包时传入 GitHub Release 上的正式安装包，脚本核对文件名和 SHA-256 与安装与激活页一致后，把它放进 `/download/`，生成 `output/tangrow-site.tar.gz`：

```sh
npm run package:site -- path/to/tangrow-x.y.z.zip
```

把包解压到服务器的站点目录即可更新，解压后核对三个页面、价格、链接和安装包下载。授权接口与官网同域，路径以 `/v1/` 开头，站点目录里不要出现同名路径。服务器配置不放在本仓库。

插件发新版后，把 [config.js](config.js) 的安装包地址，以及 [安装与激活页](start/index.html) 里的版本号、文件名、大小、SHA-256 和 Release 链接改成新版本，再重新打包。

同时对照 [产品定位第 4 节](../docs/POSITIONING.md#4-当前实现状态) 更新「即将推出」文案和首屏事实行里的版本号，并重新截取两张分享图（1200×630 的首屏）。设计与文案口径见 [官网设计说明](../docs/design/landing-notes.md)。
