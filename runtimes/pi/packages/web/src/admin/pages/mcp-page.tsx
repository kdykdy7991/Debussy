import type { McpServerDetail, McpServerSummary, McpStreamableHttpConfig, McpToolRef } from "@earendil-works/pi-protocol";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { McpApi, McpApiError } from "../api/mcp-api.ts";
import { useAdminAuth } from "../auth/admin-auth-context.tsx";
import { AuroraButton } from "../aurora/Button.tsx";
import dialogStyles from "../components/dialog.module.css";
import { Dialog } from "../components/dialog.tsx";
import { McpTokenDialog, type McpTokenTarget } from "../components/mcp-token-dialog.tsx";
import { useDialogs } from "../components/use-dialogs.tsx";
import { navigate } from "../router.ts";
import { deleteMcpWithConfirmation } from "./mcp-delete.ts";
import styles from "./mcp-page.module.css";
import { SensitiveRulesEditor, sensitiveRulesSectionId } from "./mcp-sensitive-rules.tsx";

type DetailTab = "overview" | "tools" | "revisions" | "agents";

function formatDate(value: string): string {
	const date = new Date(value);
	if (Number.isNaN(date.getTime())) return value;
	return new Intl.DateTimeFormat("zh-CN", {
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
		second: "2-digit",
		hour12: false,
	}).format(date);
}

function currentConfig(detail: McpServerDetail): McpStreamableHttpConfig | null {
	return detail.revisions.find((revision) => revision.revision === detail.currentRevision)?.config ?? null;
}

function Connection({ detail }: { readonly detail: McpServerDetail }): React.ReactElement {
	if (detail.lastTest === null) return <span className={styles.untested}>未连接</span>;
	if (!detail.lastTest.ok) return <span className={styles.failed}>连接失败</span>;
	return (
		<span className={styles.connected}>
			已连接{detail.lastTest.latencyMs === null ? "" : ` · ${detail.lastTest.latencyMs}ms`}
		</span>
	);
}

export function AdminMcpPage(): React.ReactElement {
	const { dialog, ...dialogs } = useDialogs();
	const { controller } = useAdminAuth();
	const apiRef = useRef<McpApi | null>(null);
	if (apiRef.current === null) apiRef.current = new McpApi({ auth: controller });
	const api = apiRef.current;
	const [items, setItems] = useState<readonly McpServerSummary[]>([]);
	const [details, setDetails] = useState<ReadonlyMap<string, McpServerDetail>>(new Map());
	const [selectedId, setSelectedId] = useState<string | null>(null);
	const [query, setQuery] = useState("");
	const [status, setStatus] = useState<"all" | "enabled" | "disabled">("all");
	const [connection, setConnection] = useState<"all" | "connected" | "failed" | "untested">("all");
	const [loading, setLoading] = useState(true);
	const [busy, setBusy] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [tab, setTab] = useState<DetailTab>("overview");
	const [showCreate, setShowCreate] = useState(false);
	const [editingId, setEditingId] = useState<string | null>(null);
	const [name, setName] = useState("");
	const [endpoint, setEndpoint] = useState("");
	const [authentication, setAuthentication] = useState<McpStreamableHttpConfig["authentication"]>("none");
	const [bearerToken, setBearerToken] = useState("");
	const [tokenTarget, setTokenTarget] = useState<McpTokenTarget | null>(null);
	const [notice, setNotice] = useState<string | null>(null);

	const load = useCallback(
		async (showLoading = true) => {
			if (showLoading) setLoading(true);
			setError(null);
			try {
				const result = await api.list();
				const loaded = await Promise.all(
					result.items.map(async (item) => [item.id, await api.get(item.id)] as const),
				);
				const detailMap = new Map(loaded);
				setItems(result.items);
				setDetails(detailMap);
				setSelectedId((current) => (current && detailMap.has(current) ? current : (result.items[0]?.id ?? null)));
			} catch (cause) {
				setError(cause instanceof Error ? cause.message : String(cause));
			} finally {
				if (showLoading) setLoading(false);
			}
		},
		[api],
	);
	useEffect(() => void load(), [load]);
	useEffect(() => {
		const timer = setInterval(() => void load(false), 60_000);
		return () => clearInterval(timer);
	}, [load]);

	const selected = selectedId ? (details.get(selectedId) ?? null) : null;
	const visible = useMemo(
		() =>
			items.filter((item) => {
				const detail = details.get(item.id);
				if (
					query.trim() &&
					!`${item.name} ${item.id}`.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())
				)
					return false;
				if (status !== "all" && item.status !== status) return false;
				if (connection === "connected" && detail?.lastTest?.ok !== true) return false;
				if (connection === "failed" && detail?.lastTest?.ok !== false) return false;
				if (connection === "untested" && detail?.lastTest !== null) return false;
				return true;
			}),
		[connection, details, items, query, status],
	);

	const reportError = (cause: unknown) => {
		const requestId = cause instanceof McpApiError ? cause.requestId : null;
		setError(
			`${cause instanceof Error ? cause.message : String(cause)}${requestId ? ` · Request ID: ${requestId}` : ""}`,
		);
	};
	const act = async (key: string, action: () => Promise<unknown>) => {
		setBusy(key);
		setNotice(null);
		setError(null);
		try {
			await action();
			await load(false);
		} catch (cause) {
			reportError(cause);
		} finally {
			setBusy(null);
		}
	};
	const toggleServer = async (detail: McpServerDetail): Promise<void> => {
		if (
			detail.status === "enabled" &&
			!(await dialogs.confirm(
				`停用后，${detail.boundAgents.length} 个 Agent Revision 将无法使用此 MCP，确定继续吗？`,
				{ title: "停用 MCP Server", confirmLabel: "确认停用", destructive: true },
			))
		)
			return;
		void act(`toggle-${detail.id}`, () => api.setEnabled(detail.id, detail.status !== "enabled"));
	};
	const create = async () => {
		if (!name.trim() || !endpoint.trim()) return;
		if (authentication !== "none" && bearerToken.trim() && !/^[\x21-\x7e]+$/.test(bearerToken.trim())) {
			setError("密钥只能包含可见英文字符，不能包含空格或换行。");
			return;
		}
		await act("create", async () => {
			const config: McpStreamableHttpConfig = { transport: "streamable_http", endpoint, authentication };
			const id = editingId ?? (await api.create(name, config)).id;
			if (editingId) await api.createRevision(id, config);
			setEditingId(id);
			if (authentication !== "none" && bearerToken.trim()) await api.replaceSecret(id, bearerToken.trim());
			setSelectedId(id);
			setShowCreate(false);
			setEditingId(null);
			setName("");
			setEndpoint("");
			setAuthentication("none");
			setBearerToken("");
		});
	};
	const editConfig = async () => {
		if (!selected) return;
		const config = currentConfig(selected);
		setEditingId(selected.id);
		setName(selected.name);
		setEndpoint(config?.endpoint ?? "");
		setAuthentication(config?.authentication ?? "none");
		setBearerToken("");
		setShowCreate(true);
	};

	return (
		<section className={styles.page} aria-labelledby="mcp-title">
			{dialog}
			<header className={styles.header}>
				<div>
					<h1 id="mcp-title">MCP 管理</h1>
				</div>
				<button
					type="button"
					className={styles.createButton}
					onClick={() => {
						setEditingId(null);
						setName("");
						setEndpoint("");
						setAuthentication("none");
						setBearerToken("");
						setShowCreate(true);
					}}
				>
					＋ 新建 MCP Server
				</button>
			</header>
			{notice ? <output className={styles.successPanel}>{notice}</output> : null}
			{error ? (
				<div className={styles.error} role="alert">
					{error}
					<button type="button" onClick={() => setError(null)}>
						×
					</button>
				</div>
			) : null}
			<section className={styles.listCard} aria-label="MCP Server 列表">
				<div className={styles.toolbar}>
					<input
						aria-label="搜索 MCP Server"
						placeholder="⌕  搜索 MCP Server 名称"
						value={query}
						onChange={(event) => setQuery(event.currentTarget.value)}
					/>
					<label>
						全局启用状态
						<select value={status} onChange={(event) => setStatus(event.currentTarget.value as typeof status)}>
							<option value="all">全部</option>
							<option value="enabled">已启用</option>
							<option value="disabled">已停用</option>
						</select>
					</label>
					<label>
						连接状态
						<select
							value={connection}
							onChange={(event) => setConnection(event.currentTarget.value as typeof connection)}
						>
							<option value="all">全部</option>
							<option value="connected">已连接</option>
							<option value="failed">连接失败</option>
							<option value="untested">未连接</option>
						</select>
					</label>
					<button type="button" onClick={() => void load()} aria-label="刷新">
						↻
					</button>
				</div>
				<div className={styles.tableScroll}>
					<table className={styles.serverTable}>
						<thead>
							<tr>
								<th>名称</th>
								<th>服务地址</th>
								<th>全局启用状态</th>
								<th>连接状态</th>
								<th>工具数量</th>
								<th>已接入 Agent 数</th>
								<th>更新时间</th>
							</tr>
						</thead>
						<tbody>
							{visible.map((item) => {
								const detail = details.get(item.id);
								const config = detail ? currentConfig(detail) : null;
								return (
									<tr
										key={item.id}
										className={item.id === selectedId ? styles.selected : undefined}
										onClick={() => {
											setSelectedId(item.id);
											setTab("overview");
										}}
									>
										<td>
											<strong>{item.name}</strong>
											<small>{item.id}</small>
										</td>
										<td title={config?.endpoint}>{config?.endpoint ?? "—"}</td>
										<td>
											<button
												type="button"
												className={item.status === "enabled" ? styles.switchOn : styles.switchOff}
												aria-label={`${item.status === "enabled" ? "停用" : "启用"} ${item.name}`}
												aria-pressed={item.status === "enabled"}
												disabled={detail === undefined || busy !== null}
												style={{
													padding: 0,
													border: 0,
													cursor: busy === null ? "pointer" : "wait",
													backgroundColor: item.status === "enabled" ? "#2f9e54" : "#cbd1da",
												}}
												onClick={(event) => {
													event.stopPropagation();
													if (detail !== undefined) toggleServer(detail);
												}}
											/>
											{item.status === "enabled" ? "已启用" : "已停用"}
										</td>
										<td>{detail ? <Connection detail={detail} /> : "—"}</td>
										<td>{item.toolCount}</td>
										<td>{detail?.boundAgents.length ?? 0}</td>
										<td>{formatDate(item.updatedAt)}</td>
									</tr>
								);
							})}
						</tbody>
					</table>
				</div>
				{loading ? <div className={styles.empty}>正在加载 MCP Servers…</div> : null}
				{!loading && visible.length === 0 ? <div className={styles.empty}>没有匹配的 MCP Server</div> : null}
				<footer>共 {visible.length} 条</footer>
			</section>
			{selected ? (
				<section className={styles.detailArea}>
					<aside className={styles.detailNav}>
						<div>
							<strong>{selected.name}</strong>
							<Connection detail={selected} />
						</div>
						{(
							[
								["overview", "概览"],
								["tools", `Tools (${selected.toolCount})`],
								["revisions", `Revision (${selected.revisions.length})`],
								["agents", `接入的 Agent (${selected.boundAgents.length})`],
							] as const
						).map(([id, label]) => (
							<button
								type="button"
								key={id}
								className={tab === id ? styles.activeTab : undefined}
								onClick={() => setTab(id)}
							>
								{label}
							</button>
						))}
					</aside>
					<main className={styles.detailMain}>
						{tab === "overview" ? (
							<Overview
								detail={selected}
								busy={busy}
								onPolicy={(autoSync, inheritRules) =>
									void act("policy", () => api.setSyncPolicy(selected.id, selected.currentRevision, autoSync, inheritRules))
								}
								onTest={() =>
									void act("test", async () => {
										await api.test(selected.id);
										const { revision, added, removed, changed, skippedKeys } = await api.syncTools(selected.id);
										const summary = added.length + removed.length + changed.length
											? `新增 ${added.length} · 删除 ${removed.length} · 修改 ${changed.length}`
											: "本次同步工具无变化";
										setNotice(`「${selected.name}」连接成功 · v${revision} · ${summary}。可在 Revision 历史查看变更。${skippedKeys ? `有 ${skippedKeys} 个 Key 未能跟随，请检查版本、授权及敏感参数。` : ""}`);
									})
								}
								onEdit={() => void editConfig()}
								onSecret={() => {
									setNotice(null);
									setTokenTarget({
										id: selected.id,
										name: selected.name,
										endpoint: currentConfig(selected)?.endpoint ?? "",
										credentialLabel:
											currentConfig(selected)?.authentication === "api_key" ? "API Key" : "Bearer Token",
									});
								}}
								onToggle={() => toggleServer(selected)}
								onDelete={async () => {
									if (
										!(await dialogs.confirm(`确定删除 MCP Server“${selected.name}”吗？`, {
											title: "删除 MCP Server",
											confirmLabel: "确认删除",
											destructive: true,
										}))
									)
										return;
									void act("delete", async () => {
										await deleteMcpWithConfirmation(api, selected.id, () =>
											dialogs.confirm(
												`MCP Server“${selected.name}”仍被发布版本引用。强制删除可能导致相关 Agent 的工具调用失败，并影响正在执行的任务。确定强制删除吗？`,
												{ title: "强制删除 MCP Server", confirmLabel: "强制删除", destructive: true },
											),
										);
									});
								}}
							/>
						) : null}
						{tab === "tools" ? (
							<>
								<Tools detail={selected} />
								{selected.status === "enabled" && (
									<SensitiveRulesEditor
										key={selected.id}
										detail={selected}
										api={api}
										onPublished={() => void load(false)}
									/>
								)}
							</>
						) : null}
						{tab === "revisions" ? <Revisions detail={selected} /> : null}
						{tab === "agents" ? <Agents detail={selected} /> : null}
					</main>
					<aside className={styles.sideInfo}>
						<h3>接入的 Agent（{selected.boundAgents.length}）</h3>
						{selected.boundAgents.slice(0, 3).map((binding) => (
							<div className={styles.sideAgent} key={`${binding.agentId}-${binding.agentRevision}`}>
								<span>♙</span>
								<div>
									<strong>{binding.agentId}</strong>
									<small>rev_{binding.agentRevision}</small>
								</div>
								<button type="button" onClick={() => navigate(`/agents/${binding.agentId}`)}>
									查看 Agent
								</button>
							</div>
						))}
						{selected.boundAgents.length === 0 ? <p>暂无 Agent 接入</p> : null}
						<section>
							<h3>说明</h3>
							<ul>
								<li>全局停用后，所有 Agent 将无法使用该 MCP。</li>
								<li>启用自动同步后每 6 小时检查一次，测试连接可立即同步。</li>
								<li>工具删除或参数变化可能导致旧 Agent 调用失败，请更新绑定。</li>
								<li>已发布的 Agent Revision 不会被自动变更。</li>
							</ul>
						</section>
					</aside>
				</section>
			) : null}
			{tokenTarget ? (
				<McpTokenDialog
					key={tokenTarget.id}
					target={tokenTarget}
					onClose={() => setTokenTarget(null)}
					onSave={async (token) => {
						await api.replaceSecret(tokenTarget.id, token);
						setNotice(`已更新「${tokenTarget.name}」的 Token，请测试连接确认。`);
						await load(false);
					}}
				/>
			) : null}
			{showCreate ? (
				<Dialog
					title={editingId ? "编辑 MCP Server" : "新建 MCP Server"}
					busy={busy !== null}
					onClose={() => {
						setShowCreate(false);
						setBearerToken("");
					}}
					onSubmit={() => {
						if (
							busy === null &&
							name.trim() &&
							endpoint.trim() &&
							(authentication === "none" ||
								bearerToken.trim() ||
								(editingId && details.get(editingId)?.secretConfigured))
						)
							void create();
					}}
					footer={
						<>
							<button
								type="button"
								disabled={busy !== null}
								onClick={() => {
									setShowCreate(false);
									setBearerToken("");
								}}
							>
								取消
							</button>
							<button
								type="submit"
								className={dialogStyles.primary}
								disabled={
									busy !== null ||
									!name.trim() ||
									!endpoint.trim() ||
									(authentication !== "none" &&
										!bearerToken.trim() &&
										!(editingId && details.get(editingId)?.secretConfigured))
								}
							>
								{busy === "create" ? "保存中…" : editingId ? "保存" : "创建"}
							</button>
						</>
					}
				>
					{error ? (
						<p className={dialogStyles.error} role="alert">
							{error}
						</p>
					) : null}
					<label className={dialogStyles.field}>
						名称
						<input
							value={name}
							disabled={editingId !== null || busy !== null}
							onChange={(event) => setName(event.currentTarget.value)}
						/>
					</label>
					<label className={dialogStyles.field}>
						Streamable HTTP 地址
						<input
							disabled={busy !== null}
							value={endpoint}
							onChange={(event) => setEndpoint(event.currentTarget.value)}
							placeholder="https://mcp.example.com/mcp"
						/>
					</label>
					<label className={dialogStyles.field}>
						认证方式
						<select
							disabled={busy !== null}
							value={authentication}
							onChange={(event) => setAuthentication(event.currentTarget.value as typeof authentication)}
						>
							<option value="none">无认证</option>
							<option value="bearer">Bearer Token</option>
							<option value="api_key">API Key（X-Mcp-Api-Key）</option>
						</select>
					</label>
					{authentication !== "none" ? (
						<label className={dialogStyles.field}>
							{authentication === "api_key" ? "API Key" : "Bearer Token"}
							<input
								type="password"
								disabled={busy !== null}
								value={bearerToken}
								onChange={(event) => setBearerToken(event.currentTarget.value)}
								autoComplete="new-password"
								maxLength={16384}
								placeholder={editingId ? "留空沿用已保存的凭证" : "仅填写密钥值"}
							/>
						</label>
					) : null}
				</Dialog>
			) : null}
		</section>
	);
}

function Overview({
	detail,
	busy,
	onPolicy,
	onTest,
	onEdit,
	onSecret,
	onToggle,
	onDelete,
}: {
	readonly detail: McpServerDetail;
	readonly busy: string | null;
	readonly onPolicy: (autoSync: boolean, inheritRules: boolean) => void;
	readonly onTest: () => void;
	readonly onEdit: () => void;
	readonly onSecret: () => void;
	readonly onToggle: () => void;
	readonly onDelete: () => void;
}): React.ReactElement {
	const config = currentConfig(detail);
	return (
		<>
			<h2>服务信息</h2>
			<dl className={styles.info}>
				<div>
					<dt>Server ID</dt>
					<dd>{detail.id}</dd>
				</div>
				<div>
					<dt>服务地址</dt>
					<dd>{config?.endpoint ?? "—"}</dd>
				</div>
				<div>
					<dt>认证方式</dt>
					<dd>
						{config?.authentication === "api_key"
							? "API Key（X-Mcp-Api-Key）"
							: config?.authentication === "bearer"
								? "Bearer Token"
								: "无认证"}
					</dd>
				</div>
				<div>
					<dt>认证状态</dt>
					<dd>{config?.authentication === "none" ? "无需认证" : detail.secretConfigured ? "已配置" : "未配置"}</dd>
				</div>
				<div>
					<dt>全局启用状态</dt>
					<dd>{detail.status === "enabled" ? "已启用" : "已停用"}</dd>
				</div>
				<div>
					<dt>当前 Revision</dt>
					<dd>v{detail.currentRevision}</dd>
				</div>
				<div>
					<dt>更新时间</dt>
					<dd>{formatDate(detail.updatedAt)}</dd>
				</div>
			</dl>
			<div className={detail.lastTest?.ok ? styles.successPanel : styles.neutralPanel}>
				<strong>{detail.lastTest?.ok ? "连接成功" : detail.lastTest === null ? "尚未测试连接" : "连接失败"}</strong>
				<span>
					{detail.lastTest
						? `${formatDate(detail.lastTest.at)}${detail.lastTest.latencyMs === null ? "" : ` · 延迟 ${detail.lastTest.latencyMs}ms`}`
						: "测试连接以确认 Server 和 Tools 是否可用"}
				</span>
			</div>
			<h3 className={styles.quickTitle}>自动更新</h3>
			<div className={styles.revision}>
				<label>
					<input type="checkbox" disabled={busy !== null} checked={detail.autoSync !== false}
						onChange={(event) => onPolicy(event.target.checked, detail.inheritRules === true)} />
					每 6 小时同步工具，启动和收到工具变更通知时也检查
				</label>
				<p><label>
					<input type="checkbox" disabled={busy !== null} checked={detail.inheritRules === true}
						onChange={(event) => onPolicy(detail.autoSync !== false, event.target.checked)} />
					自动继承敏感参数规则
				</label></p>
				<p>规则一致时，新工具也会获得匹配的凭据。请在 API Key 的 MCP 工具中选择跟随方式。</p>
			</div>
			<h3 className={styles.quickTitle}>快捷操作</h3>
			<div className={styles.quickActions}>
				<button type="button" disabled={busy !== null} onClick={onTest}>
					{busy === "test" ? "测试并同步中…" : "测试连接"}
				</button>
				<button type="button" disabled={busy !== null} onClick={onEdit}>
					{busy === "edit" ? "保存中…" : "编辑配置"}
				</button>
				{config && config.authentication !== "none" ? (
					<button type="button" disabled={busy !== null} onClick={onSecret}>
						{busy === "secret" ? "保存中…" : "替换 Token"}
					</button>
				) : null}
				<button type="button" disabled={busy !== null} onClick={onToggle}>
					{busy?.startsWith("toggle-") === true
						? "更新中…"
						: detail.status === "enabled"
							? "停用 MCP"
							: "启用 MCP"}
				</button>
				<button type="button" className={styles.deleteButton} disabled={busy !== null} onClick={onDelete}>
					{busy === "delete" ? "删除中…" : "删除 MCP"}
				</button>
			</div>
		</>
	);
}

function Tools({ detail }: { readonly detail: McpServerDetail }): React.ReactElement {
	const tools = detail.revisions.find((revision) => revision.revision === detail.currentRevision)?.tools ?? [];
	return (
		<>
			<header className={styles.toolsHeader}>
				<h2>Tools（{tools.length}）</h2>
				{detail.status === "enabled" && (
					<AuroraButton
						size="sm"
						variant="ghost"
						onClick={() => document.getElementById(sensitiveRulesSectionId)?.focus()}
					>
						敏感参数规则 ↓
					</AuroraButton>
				)}
			</header>
			{tools.length === 0 ? (
				<div className={styles.tabEmpty}>尚未同步 Tools</div>
			) : (
				<div className={styles.toolGrid}>
					{tools.map((tool) => (
						<article key={tool.id}>
							<strong>{tool.name}</strong>
							<p>{tool.description ?? "暂无描述"}</p>
							<McpToolInputDetails tool={tool} />
							<small>Schema Hash: {tool.inputSchemaHash}</small>
						</article>
					))}
				</div>
			)}
		</>
	);
}

function isSchemaObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function McpToolInputDetails({ tool }: { readonly tool: McpToolRef }): React.ReactElement {
	const schema = tool.inputSchema;
	const parameters = isSchemaObject(schema.properties) ? Object.entries(schema.properties) : [];
	const required = new Set(Array.isArray(schema.required) ? schema.required : []);

	return (
		<details className={styles.toolInput}>
			<summary aria-label={`${tool.name} 的输入参数与 Schema`}>输入参数与 Schema</summary>
			{parameters.length > 0 ? (
				<dl className={styles.toolParameters}>
					{parameters.map(([name, field]) => {
						const type = isSchemaObject(field) ? field.type : undefined;
						const types = Array.isArray(type) ? type.filter((value) => typeof value === "string") : [];
						const description =
							isSchemaObject(field) && typeof field.description === "string" ? field.description : "";
						return (
							<div key={name}>
								<dt>
									<code>{name}</code> <span>{required.has(name) ? "必填" : "可选"}</span>
								</dt>
								<dd>{(typeof type === "string" ? type : types.join(" | ")) || "见 Schema"}</dd>
								{description && <dd>{description}</dd>}
							</div>
						);
					})}
				</dl>
			) : (
				<div className={styles.toolParameters}>Schema 未声明顶层参数</div>
			)}
			<pre className={styles.toolSchema} aria-label="输入 JSON Schema">
				<code>{JSON.stringify(schema, null, 2)}</code>
			</pre>
		</details>
	);
}

type Revision = McpServerDetail["revisions"][number];

export function RevisionChanges({ current, previous }: { current: Revision; previous?: Revision }): React.ReactElement {
	if (!previous) return <span>{current.revision === 1 ? "初始版本" : "缺少上一版本，无法比较"}</span>;
	const before = new Map(previous.tools.map((tool) => [tool.name, tool]));
	const after = new Map(current.tools.map((tool) => [tool.name, tool]));
	const added = current.tools.filter((tool) => !before.has(tool.name));
	const removed = previous.tools.filter((tool) => !after.has(tool.name));
	const changed = current.tools.flatMap((tool) => {
		const old = before.get(tool.name);
		if (!old) return [];
		const description = old.description !== tool.description;
		const schema = old.inputSchemaHash !== tool.inputSchemaHash;
		if (!description && !schema) return [];
		return (
			<article key={tool.name}>
				<strong>修改 · {tool.name}</strong>
				{description && (
					<>
						<p>原描述 · {old.description ?? "暂无描述"}</p>
						<p>新描述 · {tool.description ?? "暂无描述"}</p>
					</>
				)}
				{schema && (
					<>
						<h4>原输入参数</h4>
						<McpToolInputDetails tool={old} />
						<h4>新输入参数</h4>
						<McpToolInputDetails tool={tool} />
					</>
				)}
			</article>
		);
	});
	if (!added.length && !removed.length && !changed.length) return <span>工具无变化</span>;
	return (
		<details className={styles.toolInput}>
			<summary>
				查看变更 · v{previous.revision} → v{current.revision} · 新增 {added.length} · 删除 {removed.length} · 修改 {changed.length}
			</summary>
			{[...added, ...removed].map((tool) => (
				<article key={tool.name}>
					<strong>{after.has(tool.name) ? "新增" : "删除"} · {tool.name}</strong>
					<p>{tool.description ?? "暂无描述"}</p>
					<McpToolInputDetails tool={tool} />
				</article>
			))}
			{changed}
		</details>
	);
}

function Revisions({ detail }: { readonly detail: McpServerDetail }): React.ReactElement {
	const versions = new Map(detail.revisions.map((item) => [item.revision, item]));
	return (
		<>
			<h2>Revision 历史</h2>
			{[...detail.revisions].sort((a, b) => b.revision - a.revision).map((item) => (
				<section className={styles.revision} key={`${detail.id}-${item.revision}`}>
					<strong>v{item.revision}{item.revision === detail.currentRevision ? "（当前）" : ""}</strong>
					{" · "}{item.tools.length} 个工具 · {formatDate(item.createdAt)}
					<p>{item.config.endpoint}</p>
					<RevisionChanges current={item} previous={versions.get(item.revision - 1)} />
				</section>
			))}
		</>
	);
}
function Agents({ detail }: { readonly detail: McpServerDetail }): React.ReactElement {
	return (
		<>
			<h2>接入的 Agent</h2>
			{detail.boundAgents.length === 0 ? (
				<div className={styles.tabEmpty}>暂无 Agent Revision 接入</div>
			) : (
				detail.boundAgents.map((binding) => (
					<div className={styles.agentLine} key={`${binding.agentId}-${binding.agentRevision}`}>
						<div>
							<strong>{binding.agentId}</strong>
							<small>
								Agent r{binding.agentRevision} · MCP v{binding.mcpRevision}
								{binding.mcpRevision < detail.currentRevision ? " · 工具已更新，请检查并更新绑定" : ""}
							</small>
						</div>
						<button type="button" onClick={() => navigate(`/agents/${binding.agentId}`)}>
							查看 Agent
						</button>
					</div>
				))
			)}
		</>
	);
}
