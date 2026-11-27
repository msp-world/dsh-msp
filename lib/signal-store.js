/**
 * 信号路由配置的持久化（面板可视化编辑用）。
 *
 * 优先级与通知开关一致：**面板里改过的 > profile 配置里的默认值**。
 * `cordis.patch.yml` 的 `signals` 段只是种子；用户在面板上增删规则后写到
 * `~/.dsh/dsh-msp/signals.json`，下次启动以它为准——否则重启就把用户删掉的
 * 规则又装回来。
 *
 * 读写都容错：文件缺失 / 损坏 / 权限不足一律退回种子，绝不拖垮插件启动。
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
export function signalsConfigPath(home = os.homedir()) {
    return path.join(home, ".dsh", "dsh-msp", "signals.json");
}
/** 把任意外来值收敛成 `SignalsConfig`；rules 保持原样，交给 compileRules 逐条校验。 */
export function normalizeSignalConfig(value, fallback) {
    if (!value || typeof value !== "object")
        return { ...fallback, rules: [...fallback.rules] };
    const record = value;
    const inbound = typeof record.inbound === "boolean" ? record.inbound : fallback.inbound;
    const rules = Array.isArray(record.rules)
        ? record.rules
        : [...fallback.rules];
    return { inbound, rules };
}
/** 读用户覆盖；文件不存在或损坏就用种子。 */
export function loadSignalConfig(file, seed) {
    try {
        const raw = JSON.parse(fs.readFileSync(file, "utf-8"));
        return normalizeSignalConfig(raw, seed);
    }
    catch {
        return { ...seed, rules: [...seed.rules] };
    }
}
/**
 * 落盘（尽力而为）。先写临时文件再 rename：面板保存时宿主可能正在跑一轮，
 * 读到半个 JSON 会让路由把所有规则当坏数据丢掉。
 * @returns 是否写成功
 */
export function saveSignalConfig(file, config) {
    try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const tmp = `${file}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`, "utf-8");
        fs.renameSync(tmp, file);
        return true;
    }
    catch {
        return false;
    }
}
