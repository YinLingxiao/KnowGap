"use client";

import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { ArrowDown, ArrowUp, CircleCheck, Eye, EyeOff, TriangleAlert } from "lucide-react";
import { useI18n } from "@/components/LanguageProvider";
import { toApiError } from "@/lib/api/errors";
import {
  getSearchConfig, isKnownSearchProvider, saveSearchKey, saveSearchProviders, testSearchKey, testSearchProvider,
  type SearchConfig, type SearchConfigChanges, type SearchKeySource, type SearchKeyStatus,
  type SearchProviderChanges, type SearchProviderId, type SearchProviderKeySource, type SearchProviderStatus,
} from "@/lib/api/search-config";
import { cx } from "@/lib/cx";
import { Button } from "../ui/Button";
import styles from "./SearchKeyCard.module.css";
import { SettingsSaveAction, Toggle } from "./SettingsControls";
import library from "./ModelLibrary.module.css";

const SOURCE_TEXT: Record<SearchKeySource, string> = {
  saved: "已保存（来自这里）",
  environment: "已配置（来自环境变量或 .env）",
  none: "未配置，使用匿名额度",
};

const PROVIDER_KEY_SOURCE: Record<SearchProviderKeySource, string> = {
  saved: "已保存",
  environment: "来自环境变量",
  none: "未配置",
  model_library: "可使用模型库里的 DeepSeek 密钥",
};

const PROVIDER_DESCRIPTIONS: Record<SearchProviderId, string> = {
  anysearch: "支持匿名额度，可作兜底。",
  volcengine: "适合中文网页和资讯检索。",
  tavily: "适合为研究和问答检索网页资料。",
  bocha: "适合查找中文资料和网页。",
  exa: "适合按语义检索英文资料。",
  brave: "适合检索通用网页和英文资料。",
  searxng: "连接自己部署的搜索服务，无需密钥。",
  deepseek: "中文资料，带来源权威度打分",
};

type Outcome = { tone: "ok" | "error"; text: string };
type ProviderDraft = SearchProviderChanges & { clearKey?: boolean };
type ProviderDrafts = Partial<Record<SearchProviderId, ProviderDraft>>;

function searchError(error: unknown, keys: (string | undefined)[] = []) {
  const message = toApiError(error).message;
  if (keys.some((value) => {
    const key = value?.trim();
    return key && key.length >= 8 && message.includes(key);
  })) {
    return "搜索请求失败，请检查配置后重试。";
  }
  return message;
}

function SearchOutcome({ outcome }: { outcome: Outcome | null | undefined }) {
  const { tx } = useI18n();
  if (!outcome) return null;
  const ok = outcome.tone === "ok";
  const Icon = ok ? CircleCheck : TriangleAlert;
  return (
    <p className={cx(library.outcome, ok ? library.ok : library.bad)} role={ok ? "status" : "alert"}>
      <Icon size={14} aria-hidden />
      {ok ? outcome.text : tx(outcome.text)}
    </p>
  );
}

export function SearchKeyCard() {
  const { tx } = useI18n();
  const id = useId();
  const [config, setConfig] = useState<SearchConfig | null>(null);
  const [error, setError] = useState<Outcome | null>(null);

  useEffect(() => {
    let active = true;
    void getSearchConfig().then((next) => {
      if (active) setConfig(next);
    }).catch((error) => {
      if (active) setError({ tone: "error", text: searchError(error) });
    });
    return () => { active = false; };
  }, []);

  if (config?.providers) return <SearchProviders initialProviders={config.providers} />;
  if (config) return <LegacySearchKeyCard initialStatus={config} />;
  return (
    <section className={styles.root} aria-labelledby={id} data-settings-group="search">
      <div className={styles.head}><h3 id={id}>{tx("联网搜索")}</h3></div>
      {error ? <SearchOutcome outcome={error} /> : <p className={styles.status} role="status">{tx("读取中…")}</p>}
    </section>
  );
}

function LegacySearchKeyCard({ initialStatus }: { initialStatus: SearchKeyStatus }) {
  const { tx } = useI18n();
  const id = useId();
  const [status, setStatus] = useState(initialStatus);
  const [draft, setDraft] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);

  const run = async (task: () => Promise<Outcome>) => {
    setBusy(true);
    setOutcome(null);
    try {
      setOutcome(await task());
    } catch (error) {
      setOutcome({ tone: "error", text: searchError(error, [draft]) });
    } finally {
      setBusy(false);
    }
  };

  const save = () => run(async () => {
    const next = await saveSearchKey(draft);
    setStatus(next);
    setDraft("");
    setShowKey(false);
    return { tone: "ok", text: tx("已保存，下一次联网搜索就会使用，不需要重启。") };
  });

  const clear = () => run(async () => {
    const next = await saveSearchKey("");
    setStatus(next);
    setDraft("");
    setShowKey(false);
    return { tone: "ok", text: next.hasKey ? tx("已清除这里保存的密钥，改用环境变量里的。") : tx("已清除，回到匿名额度。") };
  });

  const test = () => run(async () => {
    const { results } = await testSearchKey(draft);
    return { tone: "ok", text: tx("连接正常，搜到 {count} 条结果。", { count: results }) };
  });
  const testLabel = draft.trim() ? tx("测试填写的密钥") : tx("测试当前密钥");

  return (
    <section className={styles.root} aria-labelledby={`${id}-title`} data-settings-group="search">
      <div className={styles.head}>
        <h3 id={`${id}-title`}>{tx("联网搜索")}</h3>
        <p>
          {tx("用于对话里的联网检索和「联网搜题」，服务商是 AnySearch。不填会用匿名额度，每天按 IP 计算，很容易用完；用完后搜题只能说没找到。")}
        </p>
      </div>
      <div className={styles.status} role="status">
        <span>{tx("当前：")}</span>
        <strong>{tx(SOURCE_TEXT[status.source])}</strong>
      </div>
      <label className={library.field} htmlFor={`${id}-key`}>
        <span className={library.label}>AnySearch API Key</span>
        <span className={library.keyInput}>
          <input
            id={`${id}-key`}
            className={library.input}
            aria-label="AnySearch API Key"
            type={showKey ? "text" : "password"}
            value={draft}
            disabled={busy}
            spellCheck={false}
            autoComplete="new-password"
            data-1p-ignore
            data-lpignore="true"
            placeholder={status.source === "saved" ? tx("已保存，留空则保持不变") : tx("填写 AnySearch 提供的 API Key")}
            onChange={(event) => {
              const value = event.target.value;
              setDraft(value);
              if (!value) setShowKey(false);
              setOutcome(null);
            }}
          />
          <button
            type="button"
            className={library.reveal}
            aria-label={tx(showKey ? "隐藏密钥" : "显示密钥")}
            disabled={busy || !draft}
            onClick={() => setShowKey((value) => !value)}
          >
            {showKey ? <EyeOff size={14} aria-hidden /> : <Eye size={14} aria-hidden />}
          </button>
        </span>
        <span className={library.hint}>{tx("密钥只保存在本机后端，页面不会回显；后端只返回「是否已配置」。")}</span>
      </label>
      <div className={styles.actions}>
        <SettingsSaveAction dirty={Boolean(draft.trim())}>
          <Button size="sm" variant="primary" aria-label={tx("保存联网搜索设置")} loading={busy} onClick={() => void save()}>{tx("保存")}</Button>
        </SettingsSaveAction>
        <Button size="sm" aria-label={testLabel} aria-describedby={`${id}-quota`} disabled={busy || (!draft.trim() && !status.hasKey)} onClick={() => void test()}>
          {testLabel}
        </Button>
        <Button size="sm" aria-label={tx("清除已保存")} disabled={busy || status.source !== "saved"} onClick={() => void clear()}>{tx("清除已保存")}</Button>
      </div>
      <p id={`${id}-quota`} className={styles.quota}>{tx("测试会消耗一次搜索额度。")}</p>
      <SearchOutcome outcome={outcome} />
    </section>
  );
}

function buildChanges(
  providers: SearchProviderStatus[], order: string[], drafts: ProviderDrafts,
): SearchConfigChanges {
  const changes: SearchConfigChanges = {};
  for (const [index, provider] of providers.entries()) {
    if (provider.id !== order[index]) changes.order = order;
    if (!isKnownSearchProvider(provider)) continue;
    const draft = drafts[provider.id];
    if (!draft) continue;
    const patch: SearchProviderChanges = {};
    const { enabled, baseUrl, clearKey } = draft;
    const apiKey = draft.apiKey?.trim();
    if (enabled !== undefined && enabled !== provider.enabled) patch.enabled = enabled;
    if (clearKey || apiKey) patch.apiKey = clearKey ? "" : apiKey;
    if (baseUrl !== undefined && baseUrl.trim() !== (provider.baseUrl ?? "")) patch.baseUrl = baseUrl.trim();
    if (Object.keys(patch).length) (changes.providers ??= {})[provider.id] = patch;
  }
  return changes;
}

function SearchProviders({ initialProviders }: { initialProviders: SearchProviderStatus[] }) {
  const { tx } = useI18n();
  const id = useId();
  const providerList = useRef<HTMLOListElement>(null);
  const previousRowTops = useRef<Map<Element, number> | null>(null);
  const rowAnimations = useRef(new WeakMap<Element, Animation>());
  const [providers, setProviders] = useState(initialProviders);
  const [order, setOrder] = useState(() => initialProviders.map(({ id }) => id));
  const [drafts, setDrafts] = useState<ProviderDrafts>({});
  const [pending, setPending] = useState<"save" | SearchProviderId | null>(null);
  const [saveOutcome, setSaveOutcome] = useState<Outcome | null>(null);
  const [testOutcomes, setTestOutcomes] = useState<Partial<Record<SearchProviderId, Outcome>>>({});
  const changes = buildChanges(providers, order, drafts);
  const dirty = Boolean(changes.providers || changes.order);
  const orderedProviders = [...providers].sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));

  useLayoutEffect(() => {
    const before = previousRowTops.current;
    const list = providerList.current;
    previousRowTops.current = null;
    if (!before || !list) return;

    // Measure the new layout without transforms from a previous move.
    for (const row of before.keys()) rowAnimations.current.get(row)?.cancel();
    const listTop = list.getBoundingClientRect().top;
    const offsets = Array.from(before, ([row, top]) => [row, top - (row.getBoundingClientRect().top - listTop)] as const);
    for (const [row, offset] of offsets) {
      if (Math.abs(offset) < 1) continue;
      rowAnimations.current.set(row, row.animate(
        [{ transform: `translateY(${offset}px)` }, { transform: "translateY(0)" }],
        { duration: 180, easing: "cubic-bezier(0.16, 1, 0.3, 1)" },
      ));
    }
  }, [order]);

  function updateDraft(provider: SearchProviderId, update: ProviderDraft) {
    setDrafts((value) => ({ ...value, [provider]: { ...value[provider], ...update } }));
    setSaveOutcome(null);
    setTestOutcomes((value) => ({ ...value, [provider]: undefined }));
  }

  function move(index: number, direction: -1 | 1) {
    const target = index + direction;
    if (target < 0 || target >= order.length) return;
    const list = providerList.current;
    const firstRow = list?.firstElementChild;
    if (list && typeof firstRow?.animate === "function" && !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      const listTop = list.getBoundingClientRect().top;
      previousRowTops.current = new Map(Array.from(list.children, (row) => [row, row.getBoundingClientRect().top - listTop]));
    }
    setOrder((value) => {
      const next = [...value];
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    });
    setSaveOutcome(null);
  }

  async function save() {
    if (!dirty || pending) return;
    setPending("save");
    setSaveOutcome(null);
    try {
      const { providers: saved } = await saveSearchProviders(changes);
      if (!saved) throw new Error("后端未返回搜索源配置。");
      setProviders(saved);
      setOrder(saved.map(({ id }) => id));
      setDrafts({});
      setTestOutcomes({});
      setSaveOutcome({ tone: "ok", text: tx("已保存，下一次联网搜索就会使用，不需要重启。") });
    } catch (error) {
      const keys = Object.values(drafts).map((draft) => draft.apiKey);
      setSaveOutcome({ tone: "error", text: searchError(error, keys) });
    } finally {
      setPending(null);
    }
  }

  async function test(provider: SearchProviderId) {
    if (pending) return;
    const draft = drafts[provider];
    setPending(provider);
    setTestOutcomes((value) => ({ ...value, [provider]: undefined }));
    let outcome: Outcome;
    try {
      const { results } = await testSearchProvider(provider, draft);
      outcome = { tone: "ok", text: tx("连接正常，搜到 {count} 条结果。", { count: results }) };
    } catch (error) {
      outcome = { tone: "error", text: searchError(error, [draft?.apiKey]) };
    } finally {
      setPending(null);
    }
    setTestOutcomes((value) => ({ ...value, [provider]: outcome }));
  }

  return (
    <section className={styles.root} aria-labelledby={`${id}-title`} data-settings-group="search">
      <div className={styles.head}>
        <h3 id={`${id}-title`}>{tx("联网搜索")}</h3>
        <p>{tx("按顺序使用已启用的搜索源，遇到限流或失败会自动换下一家；联网搜题会并发调用全部已启用的搜索源。")}</p>
        <p id={`${id}-quota`}>{tx("测试会消耗一次搜索额度。")}</p>
      </div>
      <ol ref={providerList} className={styles.providers} role="list">
        {orderedProviders.map((provider, index) => isKnownSearchProvider(provider) ? (
          <SearchProviderRow
            key={provider.id}
            provider={provider}
            draft={drafts[provider.id]}
            busy={pending !== null}
            testing={pending === provider.id}
            canMoveUp={index > 0}
            canMoveDown={index < orderedProviders.length - 1}
            quotaId={`${id}-quota`}
            outcome={testOutcomes[provider.id]}
            onChange={(update) => updateDraft(provider.id, update)}
            onMove={(direction) => move(index, direction)}
            onTest={() => void test(provider.id)}
          />
        ) : (
          <li key={provider.id} className={styles.provider} aria-labelledby={`${id}-provider-${index}`}>
            <div className={styles.providerInfo}>
              <div className={styles.providerTitle}>
                <h4 id={`${id}-provider-${index}`}>{tx(provider.name)}</h4>
                <span className={styles.providerStatus}>{tx("未配置")}</span>
              </div>
            </div>
          </li>
        ))}
      </ol>
      <SettingsSaveAction dirty={dirty}>
        <Button size="sm" variant="primary" aria-label={tx("保存联网搜索设置")} loading={pending === "save"} disabled={pending !== null} onClick={() => void save()}>
          {tx("保存")}
        </Button>
      </SettingsSaveAction>
      <SearchOutcome outcome={saveOutcome} />
    </section>
  );
}

function SearchProviderRow({
  provider, draft, busy, testing, canMoveUp, canMoveDown, quotaId, outcome, onChange, onMove, onTest,
}: {
  provider: SearchProviderStatus & { id: SearchProviderId };
  draft?: ProviderDraft;
  busy: boolean;
  testing: boolean;
  canMoveUp: boolean;
  canMoveDown: boolean;
  quotaId: string;
  outcome?: Outcome;
  onChange: (update: ProviderDraft) => void;
  onMove: (direction: -1 | 1) => void;
  onTest: () => void;
}) {
  const { tx } = useI18n();
  const id = useId();
  const [showKey, setShowKey] = useState(false);
  const { keySource } = provider;
  const name = tx(provider.name);
  const acceptsKey = provider.needsKey || provider.id === "anysearch";
  const savedKey = keySource === "saved";
  const clearKey = Boolean(draft?.clearKey);
  const typedKey = draft?.apiKey ?? "";
  const keyVisible = showKey && Boolean(typedKey);
  const keyLabel = tx("{name} API 密钥", { name });
  const addressLabel = tx("{name} 服务地址", { name });
  const address = draft?.baseUrl ?? provider.baseUrl ?? "";
  const missingAddress = provider.id === "searxng" && !address.trim();
  const addressHintId = `${id}-address-hint`;
  const source = provider.id === "searxng"
    ? (keySource === null ? "未配置" : provider.baseUrl ? "已配置" : "未配置")
    : keySource === "none" && !provider.needsKey
      ? "无需密钥"
      : PROVIDER_KEY_SOURCE[keySource ?? "none"];
  const willHaveKey = acceptsKey && !clearKey && (provider.hasKey || Boolean(typedKey.trim()));
  const configured = provider.id === "searxng" ? Boolean(address.trim()) : (!provider.needsKey || willHaveKey);
  const enabled = draft?.enabled ?? provider.enabled;
  const toggleDisabled = busy || (!configured && !enabled);

  return (
    <li className={styles.provider} aria-labelledby={`${id}-name`}>
      <div className={styles.rowHead}>
        <div className={styles.providerInfo}>
          <div className={styles.providerTitle}>
            <h4 id={`${id}-name`}>{name}</h4>
            <span className={styles.providerStatus}>{tx(clearKey ? "保存后清除密钥" : source)}</span>
          </div>
          <p>{tx(PROVIDER_DESCRIPTIONS[provider.id])}</p>
          {provider.id === "deepseek" && <p>{tx("每 1000 次成功请求约 5 元，从 DeepSeek 账户余额扣")}</p>}
          {keySource === "model_library" && <p>{tx("打开开关后才会使用模型库密钥。")}</p>}
        </div>
        <div className={styles.rowControls}>
          <Toggle checked={enabled} disabled={toggleDisabled} label={tx("启用 {name}", { name })} onChange={(next) => onChange({ enabled: next })} />
          <Button size="sm" variant="ghost" aria-label={tx("上移 {name}", { name })} disabled={busy || !canMoveUp} onClick={() => onMove(-1)} icon={<ArrowUp size={14} aria-hidden />} />
          <Button size="sm" variant="ghost" aria-label={tx("下移 {name}", { name })} disabled={busy || !canMoveDown} onClick={() => onMove(1)} icon={<ArrowDown size={14} aria-hidden />} />
          <Button
            size="sm"
            className={styles.testAction}
            aria-label={tx("测试 {name}", { name })}
            aria-describedby={missingAddress ? `${quotaId} ${addressHintId}` : quotaId}
            disabled={busy || missingAddress}
            loading={testing}
            onClick={onTest}
          >
            {tx("测试")}
          </Button>
        </div>
      </div>
      {(acceptsKey || provider.id === "searxng") && (
        <div className={styles.providerConfig}>
          {acceptsKey ? (
            <label className={library.field}>
              <span className={library.label}>{tx("API 密钥")}</span>
              <span className={library.keyInput}>
                <input
                  className={library.input}
                  aria-label={keyLabel}
                  type={keyVisible ? "text" : "password"}
                  value={typedKey}
                  disabled={busy}
                  spellCheck={false}
                  autoComplete="new-password"
                  data-1p-ignore
                  data-lpignore="true"
                  placeholder={savedKey && !clearKey ? tx("已保存，留空则保持不变") : tx("填写 API 密钥")}
                  onChange={(event) => {
                    const value = event.target.value;
                    if (!value) setShowKey(false);
                    onChange({ apiKey: value, clearKey: false });
                  }}
                />
                <button
                  type="button"
                  className={library.reveal}
                  aria-label={tx(keyVisible ? "隐藏 {name} 密钥" : "显示 {name} 密钥", { name })}
                  disabled={busy || !typedKey}
                  onClick={() => setShowKey((value) => !value)}
                >
                  {keyVisible ? <EyeOff size={14} aria-hidden /> : <Eye size={14} aria-hidden />}
                </button>
              </span>
            </label>
          ) : (
            <label className={library.field}>
              <span className={library.label}>{tx("服务地址")}</span>
              <input
                className={library.input}
                aria-label={addressLabel}
                aria-describedby={missingAddress ? addressHintId : undefined}
                type="url"
                value={address}
                disabled={busy}
                autoComplete="off"
                spellCheck={false}
                placeholder="http://127.0.0.1:8080"
                onChange={(event) => onChange({ baseUrl: event.target.value })}
              />
              {missingAddress && <span id={addressHintId} className={library.hint}>{tx("请先填写服务地址。")}</span>}
            </label>
          )}
          {acceptsKey && savedKey && (
            <Button
              size="sm"
              variant="ghost"
              aria-label={tx(clearKey ? "撤销清除 {name} 密钥" : "清除 {name} 已保存的密钥", { name })}
              disabled={busy}
              onClick={() => onChange({ apiKey: "", clearKey: !clearKey })}
            >
              {tx(clearKey ? "撤销清除" : "清除已保存")}
            </Button>
          )}
        </div>
      )}
      <SearchOutcome outcome={outcome} />
    </li>
  );
}
