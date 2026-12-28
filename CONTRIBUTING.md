# 参与 Tangrow

遇到普通故障或想提建议，可以先[搜索已有问题](https://github.com/tangwz/tangrow/issues)，再[选择反馈表单](https://github.com/tangwz/tangrow/issues/new/choose)。**怀疑笔记、连接密钥或授权信息泄露时，请先看[安全报告指南](SECURITY.md)，不要公开提交细节或修复补丁。**

## 在本地验证

准备 Git、Node.js 22 或更新版本、npm、`zip` 和 `unzip`。要与 [CI](.github/workflows/ci.yml) 一致，请使用 Node.js 26。将仓库 fork 到自己的账户，从最新的 `main` 创建工作分支，在仓库根目录运行以下命令。

```sh
npm ci
npm run build && npm test
```

`npm run build` 先检查 TypeScript 类型，再生成 `main.js`。开发中可用 `npm run typecheck` 单独检查类型，或用 `npx tsx --test tests/model.test.ts` 运行一个测试文件。提交前请再跑构建和完整测试。普通贡献无需配置真实密钥、发起模型请求或打包发布。

要在 Obsidian 内验证，请创建只含虚构内容的临时笔记库，按[从源码构建](README.md#从源码构建)中的安装步骤操作。正式构建会检查使用权限。开始试用会使用本机各库共享的试用机会。

## 发起合并请求

- 一次处理一个问题。说明原来的表现、复现步骤、改动和预期结果，有关联的 issue 请附上链接。修复缺陷时在 `tests/` 中补回归用例。
- 按仓库根目录的 [AGENTS.md](AGENTS.md) 核对开发约定与提交检查。术语见 [CONTEXT.md](CONTEXT.md)。界面改动同时检查简体中文和英文。
- 写明运行过的命令、结果和未验证项。涉及界面时附上临时库中实际操作的前后对照，标明 Obsidian 版本和系统。涉及输入法或多窗口时，按[原生验收说明](docs/NATIVE-IME-ACCEPTANCE.md)区分脚本模拟与实体设备实测。
- 检查提交和附件，移除笔记原文、个人路径、密钥、兑换码和授权令牌。不要提交 `main.js`、依赖目录、安装包或本机配置。

## 来源和许可

Tangrow 采用 [GPL-3.0-or-later](LICENSE)，另有 [NOTICE](NOTICE) 中的附加许可。提交前请确认你有权按项目许可提供所贡献的内容。引入第三方代码、样式、图标或模板时，注明上游链接、版本、许可和修改，按需更新[来源记录](docs/PROVENANCE.md)和[第三方声明](THIRD_PARTY_NOTICES.md)。未取得授权的材料请勿提交。再分发与对应源码要求见[许可说明](docs/LICENSING.md)。
