# dsh-magpie-autostart

Start Magpie — the local LLM gateway DSH talks to — together with DeepSeek Harness,
so opening DSH is enough and the gateway is already up when the first model request
goes out.

DSH loads this bundle at boot, probes `127.0.0.1:3425` over TCP, and only when nothing
answers there launches `magpie tray` detached. If Magpie is already running (login
autostart, a manual launch, an earlier DSH boot) the probe succeeds and the plugin
does nothing. Every failure path is logged, never thrown: a missing or broken Magpie
can never keep DSH from booting.

## Install

```bash
# from this repository
dsh plugin --profile <profile> add github:bafanglaoge/dsh-magpie-autostart

# or from a local checkout, which keeps the link live while you edit
git clone https://github.com/bafanglaoge/dsh-magpie-autostart
dsh plugin --profile <profile> add link:<absolute-path-to-the-checkout>
```

`<profile>` is the DSH profile you boot (`web`, `tui`, `headless`, or your own). The
desktop application manages its profile itself: restart DSH and the bundle is mounted,
no manual edit of `dsh.profile.bundles` needed — the package manager reconciliation
adds it.

## Configuration

Every option is optional and lives in the bundle's `cordis.patch.yml` (`config:` block),
so a fork or a private overlay can change it without touching the code:

| option | default | meaning |
| --- | --- | --- |
| `enabled` | `true` | Keep the plugin mounted but idle with `false`. |
| `executable` | `''` (discover) | Explicit path to the Magpie executable. |
| `args` | `[tray]` | Command line for the executable. `[]` opens the full window instead of the tray. |
| `address` | `127.0.0.1:3425` | Gateway endpoint probed on boot; keep it in sync with the provider `baseURL` in DSH settings. |
| `probeTimeoutMs` | `800` | Time allowed for the TCP connect attempt. |
| `readyTimeoutMs` | `0` | How long to wait for the spawned gateway to listen. `0` never blocks boot. |

Executable discovery order: the `executable` option, then `MAGPIE_EXE` in the
environment, then `magpie` / `magpie.exe` / `magpie.com` on `PATH`.

## How it behaves

```
DSH boot
  └─ plugin loaded
       ├─ TCP probe to 127.0.0.1:3425 (800 ms)
       │    ├─ open   → log "already listening", done
       │    └─ closed → resolve executable
       │                 ├─ not found → warn, done (DSH boots normally)
       │                 └─ found     → spawn <magpie> tray (detached, hidden, unref)
       │                                └─ optional readyTimeoutMs wait
       └─ any error is logged, never thrown
```

This is not the same as `magpie autostart on`: that starts Magpie when you log in.
This bundle starts it when DSH starts, which also covers the cases where you quit
Magpie from the tray, or DSH is launched before / without a session login hook.

## Uninstall

```bash
dsh plugin --profile <profile> remove dsh-magpie-autostart
```

## Development

```bash
npm test   # node --test, no dependencies
```

## 说明（中文）

DSH 启动时自动拉起 Magpie 网关：先探测 `127.0.0.1:3425`，已被监听就什么都不做；
没监听就 `spawn('magpie', ['tray'])` 以托盘模式启动（detached + unref，不弹窗、不占 DSH
进程）。找不到可执行文件、spawn 失败等一律只写日志、绝不抛出，不会拖垮 DSH 启动。

可执行文件查找顺序：`executable` 配置 → 环境变量 `MAGPIE_EXE` → `PATH` 里的
`magpie` / `magpie.exe` / `magpie.com`。

## License

MIT
