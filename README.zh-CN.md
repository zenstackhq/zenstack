[English](README.md) | 简体中文

<div align="center">
    <a href="https://zenstack.dev">
    <img src="https://raw.githubusercontent.com/zenstackhq/zenstack-docs/main/static/img/new-logo-full.png" height="64" alt="ZenStack">
    </a>
    <h1>Modern Data Layer for TypeScript Apps</h1>
    <a href="https://www.npmjs.com/package/@zenstackhq/cli?activeTab=versions">
        <img src="https://img.shields.io/npm/v/%40zenstackhq%2Fcli/latest">
    </a>
    <a href="https://www.npmjs.com/package/@zenstackhq/language">
        <img src="https://img.shields.io/npm/dm/@zenstackhq/language">
    </a>    
    <img src="https://github.com/zenstackhq/zenstack/actions/workflows/build-test.yml/badge.svg">
    <a href="https://twitter.com/zenstackhq">
        <img src="https://img.shields.io/twitter/url?style=social&url=https%3A%2F%2Fgithub.com%2Fzenstackhq%2Fzenstack">
    </a>
    <a href="https://discord.gg/Ykhr738dUe">
        <img src="https://img.shields.io/discord/1035538056146595961">
    </a>
    <a href="https://github.com/zenstackhq/zenstack/blob/main/LICENSE">
        <img src="https://img.shields.io/badge/license-MIT-green">
    </a>
</div>

# ZenStack 是什么

> 完整文档请阅读 👉🏻 https://zenstack.dev/docs 。

ZenStack 是一个 TypeScript 数据库工具包，用于开发全栈或后端的 Node.js/Bun 应用。它提供统一的数据建模与查询解决方案，具有以下特性：

- 🔧 现代 schema 优先的 ORM，兼容 [Prisma](https://github.com/prisma/prisma) 的 schema 与 API
- 📊 多用途 API —— 高层 ORM 查询 + 底层 [Kysely](https://kysely.dev) 查询构建器
- 🔐 内置访问控制与数据校验
- 🚀 高级数据建模模式，例如[多态](https://zenstack.dev/docs/orm/polymorphism)
- 🧩 面向可扩展性与灵活性而设计
- ⚙️ 自动 CRUD Web API，并为流行框架提供适配器
- 🏖️ 自动生成 [TanStack Query](https://github.com/TanStack/query) hooks，让前端 CRUD 轻松实现
- 💎 生成 [Zod](https://zod.dev) schema

# V3 的新特性

ZenStack V3 是一次重大重写。它用自建在 [Kysely](https://kysely.dev) 之上的 ORM 引擎取代了 Prisma ORM，同时保持了与 Prisma 兼容的查询 API。这一架构变化带来了我们在之前版本中无法想象的灵活性。请查看[这篇博客文章](https://zenstack.dev/blog/next-chapter-1)，了解我们为何做出这一大胆决定。

即使不使用高级功能，ZenStack 作为 Prisma 的直接替代品也能带来以下好处：

1. 纯 TypeScript 实现，不含任何 Rust/WASM 组件。
2. 更多的 TypeScript 类型推断，更少的代码生成。
3. 完全类型化的查询构建器 API，相比 Prisma 的[原始查询](https://www.prisma.io/docs/orm/prisma-client/using-raw-sql/raw-queries)或[类型化 SQL](https://www.prisma.io/docs/orm/prisma-client/using-raw-sql/typedsql) 是更好的“逃生舱口”。

# 立即试用

[![Open in StackBlitz](https://developer.stackblitz.com/img/open_in_stackblitz.svg)](https://stackblitz.com/~/github.com/zenstackhq/v3-doc-quick-start?file=zenstack%2fschema.zmodel&file=main.ts&view=editor&showSidebar=0&hideNavigation=1&hideExplorer=1)

## 安装

### 1. 创建新项目

使用以下命令脚手架一个配置好 ZenStack 的简单 TypeScript 命令行应用：

```bash
npm create zenstack@latest my-project
```

### 2. 在现有项目中进行设置

或者，如果你已有项目，可以使用 CLI 将其初始化：

```bash
npx @zenstackhq/cli@latest init
```

### 3. 手动设置

另外，你也可以手动设置：

```bash
npm install -D @zenstackhq/cli
npm install @zenstackhq/schema @zenstackhq/orm
```

然后创建一个 `zenstack` 文件夹，并在其中创建一个 `schema.zmodel` 文件。

# 文档

[https://zenstack.dev/docs/](https://zenstack.dev/docs/)

# 赞助商

感谢你们的慷慨支持！

## 当前赞助商

<table>
  <tr>
   <td align="center"><a href="https://suhyl.com/"><img src="https://avatars.githubusercontent.com/u/124434734?s=200&v=4" width="100" style="border-radius:50%" alt="Suhyl"/><br />Suhyl</a></td>
   <td align="center"><a href="https://www.marblism.com/"><img src="https://avatars.githubusercontent.com/u/143199531?s=200&v=4" width="100" style="border-radius:50%" alt="Marblism"/><br />Marblism</a></td>
   <td align="center"><a href="https://www.mermaidchart.com/"><img src="https://avatars.githubusercontent.com/u/117662492?s=200&v=4" width="100" style="border-radius:50%" alt="Mermaid Chart"/><br />Mermaid Chart</a></td>
   <td align="center"><a href="https://coderabbit.ai/"><img src="https://avatars.githubusercontent.com/u/132028505?v=4" width="100" style="border-radius:50%" alt="CodeRabbit"/><br />CodeRabbit</a></td>
   <td align="center"><a href="https://github.com/j0hannr"><img src="https://avatars.githubusercontent.com/u/52762073?v=4" width="100" style="border-radius:50%" alt="Johann Rohn"/><br />Johann Rohn</a></td>
  </tr>
</table>

## 往期赞助商

<table>
  <tr>
   <td align="center"><a href="https://github.com/baenie"><img src="https://avatars.githubusercontent.com/u/58309104?v=4" width="100" style="border-radius:50%" alt="Benjamin Zecirovic"/><br />Benjamin Zecirovic</a></td>
   <td align="center"><a href="https://github.com/umussetu"><img src="https://avatars.githubusercontent.com/u/152648499?v=4" width="100" style="border-radius:50%" alt="Ulric"/><br />Ulric</a></td>
   <td align="center"><a href="https://github.com/iamfj"><img src="https://avatars.githubusercontent.com/u/24557998?v=4" width="100" style="border-radius:50%" alt="Fabian Jocks"/><br />Fabian Jocks</a></td>
  </tr>
</table>

# 社区

加入我们的 [discord 服务器](https://discord.gg/Ykhr738dUe)，参与聊天并获取最新动态！

# 贡献者

感谢所有帮助 ZenStack 变得更好的贡献者！

### 源码

<a href="https://github.com/zenstackhq/zenstack/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=zenstackhq/zenstack" />
</a>

### 文档

<a href="https://github.com/zenstackhq/zenstack-docs/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=zenstackhq/zenstack-docs" />
</a>

## 许可证

[MIT](LICENSE)
