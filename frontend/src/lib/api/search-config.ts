/**
 * 联网搜索配置接口。密钥只随 PUT / POST 发到本机后端，后端永不回传；
 * 这里不缓存、不持久化，状态只有「是否已配置」和来源。
 */
import { API_BASE_URL } from "../config";
import { request } from "./http-client";

export type SearchKeySource = "saved" | "environment" | "none";

export interface SearchKeyStatus {
  hasKey: boolean;
  /** saved：设置页保存的；environment：环境变量或 .env；none：未配置，使用匿名额度 */
  source: SearchKeySource;
}

const SEARCH_PROVIDER_IDS = ["searxng", "deepseek", "bocha", "volcengine", "tavily", "exa", "brave", "anysearch"] as const;

export type SearchProviderId = (typeof SEARCH_PROVIDER_IDS)[number];
export type SearchProviderKeySource = SearchKeySource | "model_library";

export interface SearchProviderStatus {
  id: string;
  name: string;
  enabled: boolean;
  needsKey: boolean;
  hasKey: boolean;
  keySource: SearchProviderKeySource | null;
  baseUrl: string | null;
}

export interface SearchConfig extends SearchKeyStatus {
  providers?: SearchProviderStatus[];
}

export interface SearchProviderChanges {
  enabled?: boolean;
  apiKey?: string;
  baseUrl?: string;
}

export interface SearchConfigChanges {
  providers?: Partial<Record<SearchProviderId, SearchProviderChanges>>;
  /** Complete server order, including IDs added by newer backends. */
  order?: string[];
}

interface WireStatus {
  has_key: boolean;
  source: SearchKeySource;
}

interface WireConfig extends WireStatus {
  providers?: Array<{
    id: string;
    name: string;
    enabled: boolean;
    needs_key: boolean;
    has_key: boolean;
    key_source: string;
    base_url: string | null;
  }>;
}

function mapStatus(data: WireStatus): SearchKeyStatus {
  return { hasKey: data.has_key, source: data.source };
}

export function isKnownSearchProvider(provider: SearchProviderStatus): provider is SearchProviderStatus & { id: SearchProviderId } {
  return SEARCH_PROVIDER_IDS.some((id) => id === provider.id);
}

function mapProviderKeySource(source: string): SearchProviderStatus["keySource"] {
  switch (source) {
    case "saved":
    case "environment":
    case "none":
    case "model_library":
      return source;
    default:
      return null;
  }
}

function mapConfig(data: WireConfig): SearchConfig {
  const status = mapStatus(data);
  if (!data.providers) return status;
  return {
    ...status,
    providers: data.providers.map((provider) => ({
      id: provider.id,
      name: provider.name,
      enabled: provider.enabled,
      needsKey: provider.needs_key,
      hasKey: provider.has_key,
      keySource: mapProviderKeySource(provider.key_source),
      baseUrl: provider.base_url,
    })),
  };
}

export async function getSearchKeyStatus(): Promise<SearchKeyStatus> {
  return mapStatus(await request<WireStatus>(API_BASE_URL, "/api/search/config", { cache: "no-store" }));
}

/** 空字符串表示清除设置页保存的密钥，回到环境变量或匿名额度 */
export async function saveSearchKey(apiKey: string): Promise<SearchKeyStatus> {
  return mapStatus(await request<WireStatus>(API_BASE_URL, "/api/search/config", {
    method: "PUT", body: JSON.stringify({ anysearch_api_key: apiKey.trim() }),
  }));
}

/** 用填写的密钥搜一次，不保存；没填则测当前生效的密钥。会消耗 1 次搜索额度 */
export async function testSearchKey(apiKey: string): Promise<{ results: number }> {
  const key = apiKey.trim();
  const data = await request<{ status: string; results: number }>(API_BASE_URL, "/api/search/test", {
    method: "POST", body: JSON.stringify(key ? { anysearch_api_key: key } : {}),
  });
  return { results: data.results };
}

export async function getSearchConfig(): Promise<SearchConfig> {
  return mapConfig(await request<WireConfig>(API_BASE_URL, "/api/search/config", { cache: "no-store" }));
}

export async function saveSearchProviders({ providers, order }: SearchConfigChanges): Promise<SearchConfig> {
  const wireProviders = providers && Object.fromEntries(Object.entries(providers).map(([id, changes]) => [
    id,
    { enabled: changes.enabled, api_key: changes.apiKey?.trim(), base_url: changes.baseUrl?.trim() },
  ]));
  return mapConfig(await request<WireConfig>(API_BASE_URL, "/api/search/config", {
    method: "PUT", body: JSON.stringify({ providers: wireProviders, order }),
  }));
}

export async function testSearchProvider(
  provider: SearchProviderId,
  { apiKey, baseUrl }: Pick<SearchProviderChanges, "apiKey" | "baseUrl"> = {},
): Promise<{ provider: SearchProviderId; results: number }> {
  const data = await request<{ status: "ok"; provider: SearchProviderId; results: number }>(API_BASE_URL, "/api/search/test", {
    method: "POST",
    body: JSON.stringify({
      provider,
      api_key: apiKey?.trim() || undefined,
      base_url: provider === "searxng" ? baseUrl?.trim() || undefined : undefined,
    }),
  });
  return { provider: data.provider, results: data.results };
}
