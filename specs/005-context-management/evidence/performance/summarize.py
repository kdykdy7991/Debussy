"""Aggregate wire evidence without imputing missing provider usage."""
import argparse
import csv
import gzip
import json
from collections import Counter, defaultdict
from pathlib import Path
from statistics import median

SCALES = {"R1": 10, "R2": 30, "R3": 60, "R4": 30, "retain": 30, "J": 7}
SCALES.update({f"H{i}{kind}": n for i, n in enumerate((5, 10, 20), 1) for kind in "nr"})
COLORS = {"A": "#345a92", "B": "#396e40", "C": "#b05226", "H": "#7762a4"}


def read(path):
    reader = gzip.open if path.suffix == ".gz" else open
    with reader(path, "rt", encoding="utf-8") as stream:
        return json.load(stream)


def field(call, key):
    usage = call.get("usage") or {}
    if key in ("cached_tokens", "created_cache_tokens"):
        return (usage.get("prompt_tokens_details") or {}).get(key)
    return usage.get(key)


def observed_total(calls, key):
    values = [field(call, key) for call in calls]
    return sum(values) if values and None not in values else None


def quality_pass(op):
    flags = op.get("quality", {})
    return (
        op["state"] == "completed"
        and all(flags.get(key) is True for key in ("toolOrder", "receipt", "action"))
        and flags.get("earlyReceipt") is not False
        and flags.get("truncated") is False
    )


def run_complete(run):
    name = run["scenario"]
    expected_turns = SCALES[name] if name.startswith("H") or name == "J" else 1
    return len(run["operations"]) == expected_turns and all(map(quality_pass, run["operations"]))


def cache_ratio(cached, inputs):
    return 100 * cached / inputs if cached is not None and inputs else None


def n(value, decimals=0):
    return "—" if value is None else f"{value:,.{decimals}f}"


def med(values):
    present = [value for value in values if value is not None]
    return median(present) if present else None


def label(run):
    return f"{run['scenario']}/{run['repeat']}/{run['arm']}"


def diagnostics(op):
    return (op.get("fold") or {}).get("requests") or {}


def totals(run):
    operations = run["operations"]
    calls = [call for op in operations for call in op.get("calls", [])]
    inputs = observed_total(calls, "prompt_tokens")
    outputs = observed_total(calls, "completion_tokens")
    total = observed_total(calls, "total_tokens")
    cache = observed_total(calls, "cached_tokens")
    usage_inputs = [field(call, "prompt_tokens") for call in calls]
    markers = [call["markers"] for call in calls if call.get("markers")]
    confirms = sum((op.get("restore") or {}).get("confirmedCalls", 0) for op in operations)
    tools = Counter(tool["name"] for call in calls for tool in call["tools"])
    folds = sum(diagnostics(op).get("confirmedFoldedCount", 0) for op in operations)
    return {
        "calls": calls, "input": inputs, "output": outputs, "total": total, "cached": cache,
        "uncached": inputs - cache if inputs is not None and cache is not None else None,
        "created": observed_total(calls, "created_cache_tokens"),
        "hit": cache_ratio(cache, inputs),
        "peak": max(usage_inputs) if usage_inputs and None not in usage_inputs else None,
        "first": usage_inputs[0] if usage_inputs else None,
        "folds": folds, "confirms": confirms, "tools": tools,
        "progress": sum(m["progress"] for m in markers),
        "stale": sum(m["stale"] != "missing" for m in markers),
        "nonempty": sum(m["stale"] == "present" for m in markers),
        "marked_steps": len(markers),
        "ttft": med(call.get("firstDeltaMs") for call in calls),
        "ms": run["taskElapsedMs"],
        "request_ms": sum(call["elapsedMs"] for call in calls) if calls and all("elapsedMs" in call for call in calls) else None,
        "complete": run_complete(run),
    }


def print_table(columns, rows):
    print("| " + " | ".join(columns) + " |")
    print("|" + "|".join("---" for _ in columns) + "|")
    for row in rows:
        print("| " + " | ".join(map(str, row)) + " |")
    print()


def data_sections(data):
    runs = data["runs"]
    records = {label(run): totals(run) for run in runs}
    all_calls = [call for row in records.values() for call in row["calls"]]
    complete = sum(row["complete"] for row in records.values())
    status = Counter(call.get("status") for call in all_calls)
    settings = Counter((c.get("model"), c.get("temperature"), c.get("topP"), c.get("topK"), c.get("maxOutput"), c.get("thinking")) for c in all_calls)
    business_systems = Counter(c.get("businessSystemHash") for c in all_calls)
    business_tools = Counter(c.get("businessToolHash") for c in all_calls)
    print(f"记录 {len(runs)} 个 Task、{sum(len(r['operations']) for r in runs)} 个 Operation、{len(all_calls)} 次 Provider 请求，{complete} 个 Task 满足完整质量判定。")
    print(f"HTTP 状态 {dict(status)}。实际采样参数分布 {dict(settings)}。业务 System Prompt 哈希 {len(business_systems)} 种，业务工具 Schema 哈希 {len(business_tools)} 种。")
    print(f"Trace 关联 {sum(c['matchedTrace'] for c in all_calls)}/{len(all_calls)}。首包缓存非零 {sum(bool(field(r['calls'][0], 'cached_tokens')) for r in records.values() if r['calls'])}。")
    accounting = sum(
        field(c, "prompt_tokens") is not None
        and field(c, "completion_tokens") is not None
        and field(c, "total_tokens") == field(c, "prompt_tokens") + field(c, "completion_tokens")
        for c in all_calls
    )
    print(f"实报 input + output = total 对账 {accounting}/{len(all_calls)}。")
    prompts = defaultdict(set)
    for run in runs:
        for op in run["operations"]:
            calls = op.get("calls") or []
            if calls:
                request = calls[0]["requestMessages"]
                active = next((message["hash"] for message in reversed(request) if message["role"] == "user"), None)
                prompts[run["scenario"], run["repeat"], op["turn"]].add(active)
    a_calls = [c for run in runs if run["arm"] == "A" for c in records[label(run)]["calls"]]
    unexpected_a = sum(c["managedProtocol"] or c["stepLabels"] or c["contextCards"] for c in a_calls)
    print(f"同场景同轮首包用户消息哈希不同的轮次 {sum(len(hashes) > 1 for hashes in prompts.values())}。基线出现管理协议、标签或交接卡片 {unexpected_a}/{len(a_calls)}。\n")

    for title, family in [("ReFold 各次运行", "R"), ("Handoff 各次运行", "H"), ("联合场景各次运行", "J")]:
        subset = [r for r in runs if r["scenario"].startswith(family) or family == "R" and r["scenario"] == "retain"]
        print(f"### {title}\n")
        rows = []
        for run in subset:
            row = records[label(run)]
            rows.append([
                label(run), f"{run['order']}", n(row["input"]), n(row["output"]), n(row["total"]), n(row["peak"]),
                n(row["cached"]), n(row["uncached"]), n(row["hit"], 1), n(row["created"]), n(row["ms"] / 1000, 1),
                n(row["ttft"], 1), "通过" if row["complete"] else "未通过",
            ])
        print_table(("样本", "组序", "输入", "输出", "总量", "峰值", "缓存读取", "未命中输入", "命中 %", "创建", "Task 秒", "首增量 P50 ms", "质量"), rows)

    print("### 工具、折叠和继承\n")
    rows = []
    for run in runs:
        row = records[label(run)]
        ops = run["operations"]
        modes = Counter(op.get("handoffMode") for op in ops)
        last = (ops[-1].get("calls") or [{}])[0] if ops else {}
        rows.append([
            label(run), len(ops), len(row["calls"]), row["tools"]["lookup"],
            f"{row['tools']['restore_history']}/{row['confirms']}", row["folds"],
            f"{row['progress']}/{row['stale']}/{row['nonempty']}/{row['marked_steps']}",
            f"{modes['replace']}/{modes['fallback']}", n(last.get("contextCards")), n(last.get("oldLookupResults")),
            n(row["request_ms"] / 1000 if row["request_ms"] is not None else None, 1),
        ])
    print_table(("样本", "轮数", "调用", "业务工具", "回读/确认", "折叠 Step", "PROGRESS/STALE/非空/Step", "replace/fallback", "末轮首包 Handoff", "末轮首包旧 lookup", "Provider 秒"), rows)

    print("### 同场景配对及摊销\n")
    grouped = defaultdict(dict)
    for run in runs:
        grouped[run["scenario"], run["repeat"]][run["arm"]] = run
    rows = []
    prefix_rows = []
    for (scenario, repeat), arms in grouped.items():
        baseline = arms.get("A")
        if not baseline:
            continue
        a = records[label(baseline)]
        for arm, run in arms.items():
            if arm == "A":
                continue
            b = records[label(run)]
            deltas = [None if a[k] is None or b[k] is None else b[k] - a[k] for k in ("first", "total", "uncached", "peak")]
            elapsed_delta = (b["ms"] - a["ms"]) / 1000
            first_win = cumulative_win = None
            accum_a = accum_b = 0
            good_prefix = 0
            good_a = good_b = 0
            for ao, bo in zip(baseline["operations"], run["operations"]):
                ac, bc = ao.get("calls") or [], bo.get("calls") or []
                if not ac or not bc:
                    break
                ai, bi = field(ac[0], "prompt_tokens"), field(bc[0], "prompt_tokens")
                at, bt = observed_total(ac, "total_tokens"), observed_total(bc, "total_tokens")
                if first_win is None and ai is not None and bi is not None and bi < ai:
                    first_win = ao["turn"]
                if at is None or bt is None:
                    break
                accum_a += at
                accum_b += bt
                if good_prefix == ao["turn"] - 1 and quality_pass(ao) and quality_pass(bo):
                    good_prefix += 1
                    good_a, good_b = accum_a, accum_b
                if cumulative_win is None and accum_b < accum_a:
                    cumulative_win = ao["turn"]
            ratio = 100 * deltas[1] / a["total"] if deltas[1] is not None and a["total"] else None
            rows.append([f"{scenario}/{repeat}", f"{arm}−A", *map(n, deltas), n(ratio, 1), n(elapsed_delta, 1), n(first_win), n(cumulative_win), "是" if a["complete"] and b["complete"] else "否"])
            if scenario.startswith("H") or scenario == "J":
                prefix_rows.append([f"{scenario}/{repeat}", f"{arm}−A", good_prefix, n(good_a if good_prefix else None),
                                    n(good_b if good_prefix else None), n(100 * (good_b / good_a - 1) if good_a else None, 1)])
    print_table(("样本", "对照", "首次出站 Δ", "总 Token Δ", "未命中 Δ", "峰值 Δ", "总量 Δ %", "耗时 Δ 秒", "首包首胜轮", "累计首胜轮", "两组质量均通过"), rows)

    print_table(("样本", "对照", "双方连续首段合格轮数", "A 首段总 Token", "管理组首段总 Token", "首段 Δ %"), prefix_rows)
    print("### 业务质量异常\n")
    rows = []
    for run in runs:
        for op in run["operations"]:
            if not quality_pass(op):
                reasons = [key for key, value in op.get("quality", {}).items() if value is False and key != "truncated"]
                if op.get("quality", {}).get("truncated"):
                    reasons.append("truncated")
                rows.append([label(run), op["turn"], op["state"], op.get("error") or "—", ", ".join(reasons) or "—"])
    print_table(("样本", "轮", "状态", "错误码", "失败事实检查"), rows)

    print("### 自主轨迹的 Prefix Cache 和恢复\n")
    boundary = []
    restore_rows = []
    same = changed = same_prefix = changed_prefix = 0
    restore_appended = restore_pairs = 0
    for run in runs:
        for op in run["operations"]:
            requests = diagnostics(op).get("viewSamples", [])
            calls = {int(c["callIndex"]): c for c in op.get("calls", []) if c["callIndex"] is not None}
            for sample in requests:
                index = sample["callIndex"]
                prev_sample = next((s for s in requests if s["callIndex"] == index - 1), None)
                prev, curr = calls.get(index - 1), calls.get(index)
                if not (prev_sample and prev and curr):
                    continue
                prev_messages, messages = prev["requestMessages"], curr["requestMessages"]
                prefix = messages[:len(prev_messages)] == prev_messages
                if sample["boundary"] == prev_sample["boundary"]:
                    same += 1
                    same_prefix += prefix
                else:
                    changed += 1
                    changed_prefix += prefix
                if sample["newFoldedCount"]:
                    following = calls.get(index + 1, {})
                    boundary.append([
                        label(run), op["turn"], index, sample["boundary"], sample["newFoldedCount"],
                        "{}→{}".format(sample["before"]["estimatedTokens"], sample["after"]["estimatedTokens"]),
                        n(field(prev, "cached_tokens")), n(field(curr, "cached_tokens")), n(field(following, "cached_tokens")),
                        n(field(curr, "prompt_tokens")), n(curr.get("firstDeltaMs"), 1),
                    ])
            for sample in (op.get("restore") or {}).get("samples", []):
                index = sample.get("callIndex")
                prev = calls.get(index) or {}
                following = (calls.get(index + 1) or {}) if index is not None else {}
                if prev.get("requestMessages") and following.get("requestMessages"):
                    restore_pairs += 1
                    items = prev["requestMessages"]
                    restore_appended += following["requestMessages"][:len(items)] == items
                restore_rows.append([
                    label(run), op["turn"], index, sample.get("delivery", "—"), sample.get("returnedBytes", 0),
                    n(field(prev, "total_tokens")), n(field(following, "total_tokens")), n(following.get("elapsedMs"), 1),
                ])
    print(f"相邻模型调用整条旧消息序列逐条哈希保持前缀的比例。相同 boundary 为 {same_prefix}/{same}，boundary 推进为 {changed_prefix}/{changed}。有后续请求的 Restore 为 {restore_appended}/{restore_pairs}，该统计包括同期发生的其他投影变化。\n")
    print_table(("样本", "轮", "调用", "边界", "新折", "Pi 估算前→后", "上次缓存", "当次缓存", "下次缓存", "当次输入", "首增量 ms"), boundary)
    print_table(("样本", "轮", "发起调用", "交付", "字节", "发起请求总量", "下一请求总量", "下一请求 ms"), restore_rows)

    print("### 回退与索引继承\n")
    rows = []
    for run in runs:
        for op in run["operations"]:
            projection = ((op.get("fold") or {}).get("budget") or {}).get("projection") or {}
            inheritance = projection.get("inheritance", [])
            fallback = [item for item in inheritance if item.get("handoffMode") == "fallback"]
            if fallback or op.get("handoffMode") == "fallback" or projection.get("omittedInheritance"):
                first = (op.get("calls") or [{}])[0]
                rows.append([
                    label(run), op["turn"], len(fallback), n(first.get("oldLookupResults")),
                    n(first.get("contextCards")), n(field(first, "prompt_tokens")), op.get("handoffMode") or "—",
                    ", ".join(op.get("handoffLimitations") or []),
                ])
    print_table(("样本", "轮", "继承 fallback", "首包旧 lookup", "首包交接卡片", "首包输入", "本轮交接模式", "限制"), rows)

    print("### 固定请求重放\n")
    replays = defaultdict(list)
    for item in data["replay"]:
        if "stats" in item:
            replays[item["source"], item["mode"], item.get("index")].append(item["stats"])
        else:
            print(f"- {item['status']}")
    rows = []
    for (source, mode, index), calls in sorted(replays.items(), key=lambda entry: (entry[0][0], entry[0][1], entry[0][2] or 0)):
        rows.append([
            source, mode, index or "—", len(calls), sum(c.get("status") == 200 for c in calls),
            n(med(field(c, "prompt_tokens") for c in calls)), n(med(field(c, "cached_tokens") for c in calls)),
            n(med(c.get("firstDeltaMs") for c in calls), 1), n(med(c.get("elapsedMs") for c in calls), 1),
        ])
    print_table(("来源", "策略", "位置", "样本数", "HTTP 200", "输入 P50", "缓存 P50", "首增量 P50 ms", "请求 P50 ms"), rows)



def write_operation_csv(data, destination):
    fields = (
        "scenario", "repeat", "arm", "operation", "state", "error", "quality_pass",
        "input", "output", "total", "peak", "first_input", "cached", "uncached", "hit", "created",
        "provider_calls", "business_tools", "restore_tools", "confirmed_restores", "folded_steps",
        "handoff_created", "inherited_handoffs", "first_cached", "task_cumulative_total",
        "provider_elapsed_ms", "operation_elapsed_ms", "first_delta_p50_ms",
    )
    with destination.open("w", encoding="utf-8", newline="") as stream:
        writer = csv.DictWriter(stream, fieldnames=fields, lineterminator="\n")
        writer.writeheader()
        for run in data["runs"]:
            cumulative = 0
            for op in run["operations"]:
                records = totals({**run, "operations": [op]})
                first = (records["calls"] or [{}])[0]
                total = records["total"]
                cumulative = cumulative + total if cumulative is not None and total is not None else None
                writer.writerow({
                    "scenario": run["scenario"], "repeat": run["repeat"], "arm": run["arm"],
                    "operation": op["turn"], "state": op["state"], "error": op.get("error"),
                    "quality_pass": quality_pass(op),
                    **{key: records[key] for key in ("input", "output", "total", "peak", "cached", "uncached", "hit", "created")},
                    "first_input": records["first"], "provider_calls": len(records["calls"]),
                    "business_tools": records["tools"]["lookup"], "restore_tools": records["tools"]["restore_history"],
                    "confirmed_restores": records["confirms"], "folded_steps": records["folds"],
                    "handoff_created": op.get("handoffMode"), "inherited_handoffs": first.get("contextCards"),
                    "first_cached": field(first, "cached_tokens"), "task_cumulative_total": cumulative,
                    "provider_elapsed_ms": records["request_ms"], "operation_elapsed_ms": op.get("elapsedMs"),
                    "first_delta_p50_ms": records["ttft"],
                })


def plot(data, destination):
    import matplotlib.pyplot as plt
    from matplotlib.ticker import EngFormatter

    fig, axes = plt.subplots(3, 2, figsize=(12, 10), layout="constrained")
    used = set()
    for run in data["runs"]:
        scenario, arm, repeat = run["scenario"], run["arm"], run["repeat"]
        if repeat != 1:
            continue
        ops = run["operations"]
        color = COLORS[arm]
        if scenario == "R2" and ops and ops[0].get("calls"):
            ax = axes[0][0]
            y = [field(c, "prompt_tokens") for c in ops[0]["calls"]]
            ax.plot(range(1, len(y) + 1), y, label=arm, color=color, lw=1.8)
            used.add(ax)
        if scenario in ("H3n", "H3r"):
            mode = "-" if scenario.endswith("n") else "--"
            name = f"{arm} {'with audit' if mode == '--' else 'without audit'}"
            x = []
            first = []
            cumulative = []
            total = 0
            for op in ops:
                calls = op.get("calls") or []
                value = observed_total(calls, "total_tokens")
                if value is None:
                    break
                total += value
                x.append(op["turn"])
                first.append(field(calls[0], "prompt_tokens"))
                cumulative.append(total)
            for ax, values in ((axes[0][1], first), (axes[1][0], cumulative)):
                ax.plot(x, values, mode, color=color, label=name, lw=1.8)
                used.add(ax)
    ax = axes[1][1]
    choices = defaultdict(list)
    for row in data["replay"]:
        if row.get("mode") in ("warm", "cold", "unfolded"):
            choices[row["mode"], row["index"]].append(field(row["stats"], "cached_tokens"))
    for mode in ("warm", "cold", "unfolded"):
        pts = sorted((i, med(v)) for (key, i), v in choices.items() if key == mode)
        if pts:
            ax.plot(*zip(*pts), marker="o", ms=4, label=mode, color=COLORS[{"warm": "C", "cold": "A", "unfolded": "B"}[mode]])
            used.add(ax)
    grouped = defaultdict(list)
    for run in data["runs"]:
        if run["scenario"] in ("R1", "R2", "R3", "R4", "retain", "J"):
            grouped[run["scenario"], run["arm"]].append(totals(run)["total"])
    for ax, names, arms in ((axes[2][0], ["R1", "R2", "R3", "R4", "retain"], "ABC"), (axes[2][1], ["J"], "AHC")):
        for offset, arm in enumerate(arms):
            for i, name in enumerate(names):
                points = [v for v in grouped[name, arm] if v is not None]
                if points:
                    x = i + (offset - 1) * 0.19
                    ax.scatter([x] * len(points), points, color=COLORS[arm], label=arm if i == 0 else None, s=21)
                    used.add(ax)
        ax.set_xticks(range(len(names)), names)
    for ax, title, x_label, unit in zip(
        axes.flat,
        ("R2 · provider inputs", "H3 · first request per operation", "H3 · cumulative task tokens", "Fixed trace · prefix cache reads",
         "ReFold · all measured runs", "Joint task · measured runs"),
        ("Provider call", "Operation", "Operation", "Replay sequence position", "Scenario", "Scenario"),
        ("Input tokens", "Input tokens", "Total tokens", "Cached tokens", "Total tokens", "Total tokens"),
    ):
        ax.set(title=title, xlabel=x_label, ylabel=unit)
        ax.grid(alpha=0.2)
        ax.yaxis.set_major_formatter(EngFormatter())
        if ax in used and ax.get_legend_handles_labels()[0]:
            ax.legend(frameon=False, fontsize="small")
        elif ax not in used:
            ax.text(0.5, 0.5, "No measured data available", transform=ax.transAxes, ha="center")
    fig.suptitle("Router context management · real Qwen / vLLM")
    fig.savefig(destination)
    plt.close(fig)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("evidence", type=Path)
    parser.add_argument("--chart", type=Path)
    parser.add_argument("--operation-csv", type=Path)
    args = parser.parse_args()
    data = read(args.evidence)
    data_sections(data)
    if args.operation_csv:
        write_operation_csv(data, args.operation_csv)
    if args.chart:
        plot(data, args.chart)


if __name__ == "__main__":
    main()
