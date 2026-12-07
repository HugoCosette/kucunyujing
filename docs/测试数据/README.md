# 演示数据

这里放「按天导入」的演示剧本，用来练手和验收。**目录里的 Excel 一律不入库**（`.gitignore` 已挡），克隆后只有 README，需要本地生成：

```bash
cd tools/demo-data
npm install

# 16 个纯模拟 SKU × 9 天（教学用，4.5 MB）
node simulate-ladder.mjs

# 真实 12 个月销售 + 反推结存 + 剧本排期，10 天（约 75 MB，读 tools/cleaning/data/1203）
node --max-old-space-size=6144 build-real-rolling-demo.mjs
```

| 目录 | 剧本 | 生成器 | 体积 |
| --- | --- | --- | --- |
| `滚动导入演示2.0/`（本地生成） | 16 个模拟 SKU × 9 天：场景 A/B 阶梯、场景 C 六色（外部单 / 没下成 / 少排 / 多排 / 分批 / 新老交替） | `tools/demo-data/simulate-ladder.mjs` | 约 4.5 MB |
| [滚动导入-真实11月/](./滚动导入-真实11月/README.md) | 真实 12 个月销售 + 反推结存，10 天，12 个演员 SKU | `tools/demo-data/build-real-rolling-demo.mjs` | 约 75 MB |

导入方式：主面板「导入分表」→ 选该天文件夹里的 5 张（真实 11 月只有 3 张，产品资料选「系统缓存」）→ 按 `day-01 → day-09` 顺序逐日导入。

`滚动导入-11月.rar` 是本机打包的备份，同样不入库。两个演示目录都**不在仓库里**，删掉后按上面的命令重新生成即可。
